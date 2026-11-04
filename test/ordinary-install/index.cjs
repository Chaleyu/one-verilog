const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const {activateExtensionFromRoot} = require('../host/assert-extension-root.cjs');

exports.run = async () => {
  const checks=[];
  const report={passed:false,checks,vscodeVersion:vscode.version,workspaceTrusted:vscode.workspace.isTrusted};
  try {
    const extension=await activateExtensionFromRoot({extensionId:'local.one-verilog',extensionRoot:process.env.HDL_ORDINARY_EXTENSION});
    assert.ok(extension);
    const setting=vscode.workspace.getConfiguration('hdlToolkit');
    for(const key of ['verible.path','vhdlLs.path']) {
      const inspected=setting.inspect(key);
      assert.equal(inspected.globalValue,undefined);
      assert.equal(inspected.workspaceValue,undefined);
      assert.equal(inspected.workspaceFolderValue,undefined);
      assert.equal(setting.get(key),'');
    }
    checks.push('default configuration: no external tool paths');
    const root=process.env.HDL_ORDINARY_WORKSPACE;
    for(const name of ['verible.filelist','vhdl_ls.toml'])assert.equal(fs.existsSync(path.join(root,name)),false);
    const top=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'top.sv')));
    assert.ok(!vscode.workspace.textDocuments.some(doc=>doc.uri.fsPath===path.join(root,'child.sv')));
    const definitions=async(document,needle)=> {
      const position=document.positionAt(document.getText().lastIndexOf(needle));
      const result=await vscode.commands.executeCommand('vscode.executeDefinitionProvider',document.uri,position);
      return result ?? [];
    };
    const hover=async(document,needle)=> {
      const position=document.positionAt(document.getText().lastIndexOf(needle));
      const result=await vscode.commands.executeCommand('vscode.executeHoverProvider',document.uri,position);
      return (result??[]).flatMap(item=>item.contents.map(content=>typeof content==='string'?content:content.value)).join('\n');
    };
    const moduleDefinitions=await definitions(top,'child dut');
    assert.equal(moduleDefinitions.length,1,'Unopened child must resolve without tools or filelist');
    assert.equal(path.basename((moduleDefinitions[0].targetUri??moduleDefinitions[0].uri).fsPath),'child.sv');
    checks.push('SV unopened cross-file module definition');
    assert.equal(vscode.workspace.workspaceFolders.length,3);
    checks.push('same-name modules in sibling and nested workspace roots are excluded');
    assert.match(await hover(top,'child dut'),/module child/u);
    assert.match(await hover(top,'child dut'),/input logic clk/u);
    checks.push('SV module hover contains actual interface');
    const port=await definitions(top,'clk(clock)');
    assert.equal(path.basename((port[0]?.targetUri??port[0]?.uri)?.fsPath??''),'child.sv');
    assert.match(await hover(top,'clk(clock)'),/input logic clk/u);
    checks.push('SV named port definition and hover');
    assert.match(await hover(top,'clock);'),/logic clock/u);
    checks.push('SV local variable hover');
    const vhdl=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'top.vhd')));
    const entity=await definitions(vhdl,'child_vhdl');
    assert.equal(path.basename((entity[0]?.targetUri??entity[0]?.uri)?.fsPath??''),'child.vhd');
    assert.match(await hover(vhdl,'child_vhdl'),/port/u);
    checks.push('VHDL unopened entity definition and interface hover');
    const importer=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'importer.sv')));
    assert.match(await hover(importer,'WIDTH'),/parameter WIDTH=8/u);
    assert.equal(path.basename((await definitions(importer,'WIDTH'))[0].uri.fsPath),'app_settings.sv');
    const scoped=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'scoped.vhd')));
    assert.match(await hover(scoped,'WIDTH'),/constant WIDTH: integer/u);
    assert.equal(path.basename((await definitions(scoped,'WIDTH'))[0].uri.fsPath),'settings.vhd');
    assert.match(await hover(scoped,'plus(1'),/function plus\(a, b: integer\)/u);
    assert.match(await hover(scoped,'value := plus'),/variable value: integer/u);
    assert.match(await hover(scoped,'value <= 2'),/signal value: integer/u);
    checks.push('unopened package imports, VHDL function hovers and sibling process isolation');
    const child=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'child.sv')));
    const change=new vscode.WorkspaceEdit();
    change.replace(child.uri,new vscode.Range(child.positionAt(0),child.positionAt(child.getText().length)),'module child(input bit clk); endmodule\n');
    assert.equal(await vscode.workspace.applyEdit(change),true);
    assert.match(await hover(top,'clk(clock)'),/input bit clk/u);
    checks.push('unsaved target declaration changes invalidate hover');
    const single=await vscode.workspace.openTextDocument({language:'systemverilog',content:'module alone; logic flag; assign out=flag; endmodule'});
    assert.equal((await definitions(single,'flag;'))[0].uri.toString(),single.uri.toString());
    assert.match(await hover(single,'flag;'),/logic flag/u);
    checks.push('untitled single-document definition and hover');
    const dynamic=await vscode.workspace.openTextDocument({language:'systemverilog',content:'module caller; added fresh(); endmodule'});
    const dynamicUri=vscode.Uri.file(path.join(root,'caller.sv'));
    const create=new vscode.WorkspaceEdit();
    create.createFile(dynamicUri,{overwrite:false});
    create.insert(dynamicUri,new vscode.Position(0,0),dynamic.getText());
    assert.equal(await vscode.workspace.applyEdit(create),true);
    const caller=await vscode.workspace.openTextDocument(dynamicUri);
    await caller.save();
    assert.equal((await definitions(caller,'added')).length,0);
    const addedUri=vscode.Uri.file(path.join(root,'added.sv'));
    const add=new vscode.WorkspaceEdit();
    add.createFile(addedUri,{overwrite:false});
    add.insert(addedUri,new vscode.Position(0,0),'module added; endmodule\n');
    assert.equal(await vscode.workspace.applyEdit(add),true);
    await (await vscode.workspace.openTextDocument(addedUri)).save();
    const eventually=async(predicate)=>{
      for(let attempt=0;attempt<40;attempt++) {
        if(await predicate())return;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.fail('File change did not refresh navigation within four seconds');
    };
    await eventually(async()=> (await definitions(caller,'added')).length===1);
    const remove=new vscode.WorkspaceEdit();remove.deleteFile(addedUri);
    assert.equal(await vscode.workspace.applyEdit(remove),true);
    await eventually(async()=> (await definitions(caller,'added')).length===0);
    checks.push('created and deleted source files refresh navigation');
    const pinConfig=vscode.Uri.file(path.join(root,'pincheck.json'));
    const before=fs.readdirSync(root).sort();
    const checked=await vscode.commands.executeCommand('hdlToolkit.pinCheck.check',pinConfig);
    assert.equal(checked.state,'checked');
    assert.equal(checked.result.report.pin_count,1);
    const prepared=await vscode.commands.executeCommand('hdlToolkit.pinCheck.prepare',pinConfig);
    assert.equal(prepared.state,'prepared');
    assert.deepEqual(fs.readdirSync(root).sort(),before,'Check and Prepare must not write output');
    checks.push('public pincheck Check and Prepare work offline without writing output');
    const cancelled=new vscode.CancellationTokenSource();cancelled.cancel();
    try {
      for(const command of ['hdlToolkit.pinCheck.check','hdlToolkit.pinCheck.prepare']) {
        const result=await vscode.commands.executeCommand(command,pinConfig,cancelled.token);
        assert.equal(result.state,'cancelled');
      }
    } finally {cancelled.dispose();}
    checks.push('public pincheck commands respect a pre-cancelled request');
    const formatDocument=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'format.vhd')));
    assert.equal(formatDocument.languageId,'vhdl');
    const formatEdits=await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider',formatDocument.uri,
      {tabSize:2,insertSpaces:true});
    assert.ok(formatEdits.length>0,'Bundled VHDL formatter must work with no external tools');
    const formatChange=new vscode.WorkspaceEdit();formatChange.set(formatDocument.uri,formatEdits);
    assert.equal(await vscode.workspace.applyEdit(formatChange),true);
    assert.match(formatDocument.getText(),/\n  value <= '1';\n/u);
    checks.push('default-installed VHDL language recognition and bundled formatting');
    const xdc=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'timing.xdc')));
    assert.equal(xdc.languageId,'xdc');
    const completions=await vscode.commands.executeCommand('vscode.executeCompletionItemProvider',xdc.uri,new vscode.Position(0,3));
    const label=item=>typeof item.label==='string'?item.label:item.label.label;
    assert.ok(completions.items.some(item=>label(item)==='create_clock'));
    const options=await vscode.commands.executeCommand('vscode.executeCompletionItemProvider',xdc.uri,new vscode.Position(1,14));
    assert.ok(options.items.some(item=>label(item)==='-period'));
    assert.match(await hover(xdc,'create_clock'),/Vivado 2024\.2/u);
    checks.push('default-installed offline XDC command/options completion and sourced hover');
    report.passed=true;
  } catch(error) {report.error=error.stack??String(error);throw error;}
  finally {fs.writeFileSync(process.env.HDL_ORDINARY_OUTPUT,JSON.stringify(report,null,2));}
};
