const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vscode = require("vscode");
const { activateExtensionFromRoot } = require("../host/assert-extension-root.cjs");

const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
async function wait(probe,label) {
  for (let i=0; i<100; ++i) {
    const value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error("Timed out: " + label);
}
exports.run = async () => {
  const checks = [];
  const embedded = process.env.HDL_LSP_EMBEDDED==="1";
  const evidence = { checks, vscodeVersion:vscode.version };
  const save = () => fs.writeFileSync(process.env.HDL_LSP_OUTPUT,JSON.stringify(evidence,null,2));
  async function inspect(stage) {
    if (!process.env.HDL_INSPECT_INSTANCES) return;
    await delay(800);
    fs.writeFileSync(path.join(process.env.HDL_LSP_ROOT,".research/inspect-stage"),stage);
    await delay(Number(process.env.HDL_INSPECT_INSTANCES) || 3200);
  }
  let api;
  try {
    if (process.env.HDL_LSP_EXPECTED_EXTENSION_ROOT) {
      ({api} = await activateExtensionFromRoot({extensionId:"chale.one-hdl",
        extensionRoot:process.env.HDL_LSP_EXPECTED_EXTENSION_ROOT}));
    } else {
      const extension = vscode.extensions.getExtension("chale.one-hdl");
      assert.equal(extension.extensionPath,process.env.HDL_LSP_EXTENSION_ROOT);
      api = await extension.activate();
    }
    const folder = vscode.workspace.workspaceFolders[0];
    const file = name => vscode.Uri.joinPath(folder.uri,name);
    const exec = (command,...args) => vscode.commands.executeCommand("OneHDL.slang."+command,...args);
    const service = () => api.languageServices.reports().find(s=>s.root===folder.uri.toString());
    const selected = await vscode.workspace.openTextDocument(file("selected.sv"));
    await vscode.window.showTextDocument(selected);
    await api.languageServices.ensureDocument(selected);
    await api.projects.refresh(folder.uri);
    assert.equal(service().family,"slang");
    assert.equal(service().source,embedded ? "cache" : "explicit");
    if (embedded) {
      const config = vscode.workspace.getConfiguration("OneHDL",folder.uri);
      for (const setting of ["verible.path","validation.slang.path","languageServices.slangServerPath"]) {
        assert.equal(config.get(setting),"");
      }
      assert.equal(config.get("languageServices.backend"),"auto");
      assert.equal((await api.tools.status("slang")).active,undefined,"CLI should stay lazy");
      const status = await api.tools.status("slang-server");
      assert.equal(status.verified,true);
      assert.equal(status.active.executables[0].path,service().executable);
      assert.ok(Array.isArray(await api.formatDocument(selected,{tabSize:2,insertSpaces:true})));
      assert.equal((await api.tools.status("verible")).verified,true);
      checks.push("empty settings use verified embedded Slang server and Verible formatter, CLI remains lazy");
    }
    const other = vscode.workspace.workspaceFolders[1];
    const sibling = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(other.uri,"selected.sv"));
    await api.languageServices.ensureDocument(sibling);
    const neighbor = () => api.languageServices.reports().find(s=>s.root===other.uri.toString());
    const otherPid = neighbor().pid;
    const locate = async (document,line,report=service) => wait(async () => {
      if (report()?.state!=="running") return false;
      const items = await vscode.commands.executeCommand("vscode.executeDefinitionProvider",document.uri,new vscode.Position(8,19));
      return items?.some(x=>(x.targetUri ?? x.uri).fsPath===document.uri.fsPath && (x.targetRange ?? x.range).start.line===line)
        && report()?.lastDefinition==="server";
    }, "raw server definition in "+document.uri.fsPath+" at "+line);
    await locate(selected,6);
    await locate(sibling,6,neighbor);
    checks.push("server resolves fallback without PICK");
    const plan = await exec("preview",file("select.xpr"),"design");
    assert.deepEqual(plan.issues,[]);
    assert.deepEqual(plan.defines,["PICK"]);
    assert.equal(plan.top,"selected");
    assert.ok(!fs.existsSync(file(".slang/server.json").fsPath));
    checks.push("read-only XPR preview");
    await inspect("preview");
    await exec("createConfig");
    await wait(()=>service()?.slangBuild===plan.build,"server acknowledgement");
    await locate(selected,4);
    checks.push("native Slang receives generated build, macro and ordered include dirs");
    await delay(550);
    const doctor = await vscode.commands.executeCommand("OneHDL.doctor");
    assert.equal(doctor.slangProjects.find(p=>p.root===folder.uri.toString()).state,"server acknowledged build path");
    const generated = await exec("elaborate",folder.uri);
    assert.equal(generated.roots[0].path,"selected");
    assert.equal(generated.evidence.state,"compiled");
    assert.match(generated.evidence.version,/slang version/i);
    assert.match(generated.evidence.inputDigest,/^[a-f0-9]{64}$/);
    assert.ok(Object.keys(generated.evidence.sources).some(file=>file.endsWith("selected.sv")));
    const evidenceDoctor = await vscode.commands.executeCommand("OneHDL.doctor");
    assert.equal(evidenceDoctor.slangProjects.find(p=>p.root===folder.uri.toString()).evidence.batch,generated.evidence.batch);
    const batch=await exec("evidence",folder.uri);
    assert.equal(batch.batch,generated.evidence.batch);
    assert.equal(batch.roots[0].path,"selected");
    assert.equal(vscode.window.activeTextEditor.document.uri.scheme,"one-hdl-slang");
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    checks.push("Doctor and CLI reuse the reviewed XPR after creation");
    const beforeReload = service().generation;
    fs.writeFileSync(file(plan.build).fsPath,plan.filelist.replace('"-D"\n"PICK"\n',""));
    await wait(()=>service()?.generation > beforeReload && service()?.state==="running"
      && service()?.slangBuild===plan.build,"new Slang process acknowledges the modified build");
    await locate(selected,6);
    await locate(sibling,6,neighbor);
    assert.equal(neighbor().pid,otherPid);
    assert.ok(!fs.existsSync(vscode.Uri.joinPath(other.uri,".slang").fsPath));
    const changed = await vscode.commands.executeCommand("OneHDL.doctor");
    assert.equal(changed.slangProjects.find(p=>p.root===folder.uri.toString()).state,"stale");
    await assert.rejects(exec("elaborate",folder.uri),/changed/);
    checks.push("removing PICK reverses raw server definition in A and preserves B");
    const config = vscode.workspace.getConfiguration("OneHDL",folder.uri);
    const update = (key,value) => config.update(key,value,vscode.ConfigurationTarget.WorkspaceFolder);
    const target = await vscode.workspace.openTextDocument(file("top.sv"));
    await vscode.window.showTextDocument(target);
    await api.languageServices.ensureDocument(target);
    const run = async () => (await api.validation.runDocument()).find(x=>x.backendId==="slang");
    const cli = () => api.validation.availability(folder.uri.toString()).find(x=>x.backendId==="slang");
    async function saveTarget() {
      const edit = new vscode.WorkspaceEdit();
      edit.insert(target.uri,new vscode.Position(0,0),"// save validation\n");
      assert.ok(await vscode.workspace.applyEdit(edit));
      assert.ok(await target.save());
    }
    assert.equal(cli().enabled,false);
    await saveTarget();
    await delay(500);
    assert.notEqual(cli().lastRun?.documentVersion,target.version);
    assert.equal(await run(),undefined);
    await update("validation.slang.enabled",true);
    const manual = await run();
    assert.ok(manual.result?.invocations?.length, JSON.stringify(manual));
    if (embedded) {
      const status = await api.tools.status("slang");
      assert.equal(status.verified,true);
      const binary = status.active.executables[0].path;
      assert.equal(manual.result.invocations[0].executable,binary);
      assert.equal(cli().executable,binary);
      assert.equal((await api.tools.resolveTool("slang","slang",{environment:{PATH:""}})).executable,binary);
      await update("validation.slang.path",file("missing-cli").fsPath);
      assert.equal(cli().state,"tool-missing");
      assert.equal((await run()).result.status,"unavailable");
      await update("validation.slang.path",undefined);
      checks.push("validation reuses verified CLI and refuses an invalid explicit override");
    } else {
      assert.equal(manual.result.invocations[0].executable,process.env.HDL_SLANG_CLI);
      checks.push("explicit Slang server and CLI paths take priority over embedded binaries");
    }
    await update("validation.slang.enabled",false);
    assert.equal(cli().enabled,false);
    assert.equal(await run(),undefined);
    await update("validation.slang.enabled",undefined);
    await update("languageServices.backend","verible");
    await wait(()=>service()?.family==="verible" && service().state==="running","switch to Verible");
    assert.equal(service().source,embedded ? "cache" : "explicit");
    const beforeSave = api.projects.reports().find(p=>p.root===folder.uri.toString()).generation;
    await saveTarget();
    await wait(()=>cli().lastRun?.documentVersion===target.version,"automatic Slang CLI on save");
    assert.ok(cli().lastRun.projectGeneration > beforeSave, JSON.stringify(cli().lastRun));
    checks.push("real saves suppress duplicate validation and restore it on the updated index after switching");
    const restored = await run();
    assert.ok(restored.result?.invocations?.length,JSON.stringify(restored));
    checks.push("auto CLI suppressed, explicit CLI runs or stops, Verible restores auto CLI");
    const affected = await api.projects.savedTestImpact(folder);
    assert.ok(affected.some(t=>t.name==="tb_saved" && t.chainText==="tb_saved -> top"), JSON.stringify(affected));
    assert.deepEqual(await api.projects.savedTestImpact(other),[]);
    checks.push("saved changes reach the correct testbench and stay in one root");
    await api.projects.refresh(folder.uri);
    // Do not overlap the save/validation case above with the macro expansion
    // case. Filesystem notifications may arrive after the synchronous save.
    const project = () => api.projects.reports().find(p => p.root === folder.uri.toString());
    let previousGeneration, stableSince;
    await wait(() => {
      const report = project();
      if (!report || report.status !== "ready" || previousGeneration !== report.generation) {
        previousGeneration = report?.generation;
        stableSince = Date.now();
        return false;
      }
      return Date.now() - stableSince >= 750;
    }, "saved project generation to settle before preprocessing");
    const classes = await exec("preview",file("classes.fl"),undefined,"bench");
    assert.equal(classes.generation, project().generation);
    const expanded = await exec("preprocess",folder.uri);
    assert.equal(expanded?.scheme, "one-hdl-slang", "Macro expansion was cancelled or superseded");
    assert.match((await vscode.workspace.openTextDocument(expanded)).getText(),/int payload_count/);
    await exec("elaborate",folder.uri);
    const related = await exec("symbols",folder.uri,"types_pkg::driver");
    assert.ok(related.some(r=>r.label==="types_pkg::base_driver" && r.relation.startsWith("Base of")));
    const registrations = await exec("factory",folder.uri,"driver");
    assert.ok(registrations.some(r=>r.relation.startsWith("Registration")));
    checks.push("expanded macros, class ancestry and UVM factory sites");
    const cliPlan = await exec("preview",file("design.fl"),undefined,"top");
    assert.deepEqual(cliPlan.files,[file("design.sv").fsPath]);
    const result = await exec("elaborate",folder.uri);
    assert.ok(result, "Instance build cancelled");
    assert.deepEqual(result.roots[0].children.find(s=>s.path==="top.y").parameters,["WIDTH=16"]);
    checks.push("installed compiler worker expands parameters and generate");
    await inspect("tree");
    const trace = await exec("trace",folder.uri,"top.q");
    assert.deepEqual(trace.links.filter(x=>x.edge.to==="top.q").map(x=>x.edge.from),["top.x.o","top.y.o"]);
    checks.push("trace keeps both drivers");
    await inspect("trace");
    const edit = new vscode.WorkspaceEdit();
    edit.insert(file("design.sv"),new vscode.Position(0,0),"// changed\n");
    assert.ok(await vscode.workspace.applyEdit(edit));
    await assert.rejects(exec("trace",folder.uri,"top.q"),/Elaborate/);
    await assert.rejects(exec("elaborate",folder.uri),/Save|changed/);
    const staleDoctor=await vscode.commands.executeCommand("OneHDL.doctor");
    assert.equal(staleDoctor.slangProjects.find(p=>p.root===folder.uri.toString()).evidence.state,"stale");
    checks.push("unsaved edits invalidate instance data and block stale requests");
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
    evidence.passed = true;
    save();
  } catch (error) {
    evidence.passed=false;
    evidence.error=error.stack;
    evidence.services=api?.languageServices.reports();
    save();
    throw error;
  }
};
