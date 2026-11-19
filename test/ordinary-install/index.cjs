const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const {activateExtensionFromRoot} = require('../host/assert-extension-root.cjs');

exports.run = async () => {
  const checks=[];
  const report={passed:false,checks,vscodeVersion:vscode.version,workspaceTrusted:vscode.workspace.isTrusted};
  try {
    const extension=await activateExtensionFromRoot({extensionId:'chale.one-verilog',extensionRoot:process.env.HDL_ORDINARY_EXTENSION});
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
    const completionUri=vscode.Uri.file(path.join(root,'completion.sv'));
    await vscode.workspace.fs.writeFile(completionUri,Buffer.from('module completion;\nchi\nendmodule\n'));
    const completionDocument=await vscode.workspace.openTextDocument(completionUri);
    const suggestions=await vscode.commands.executeCommand('vscode.executeCompletionItemProvider',completionDocument.uri,new vscode.Position(1,3));
    const childSuggestion=suggestions?.items.find(item=>(typeof item.label==='string'?item.label:item.label.label)==='child');
    assert.ok(childSuggestion,'Unopened project module name must be offered without tools or filelist');
    assert.match(childSuggestion.detail,/source|源码/iu);
    checks.push('source-labelled module name completion without native tools or filelists');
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
    const aggregate=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'aggregates.sv')));
    assert.match(await hover(aggregate,'data; initial'),/logic \[7:0\] data/u);
    assert.match(await hover(aggregate,'BUSY;'),/enum logic/u);
    assert.equal(path.basename((await definitions(aggregate,'clk(b)'))[0].uri.fsPath),'child.sv');
    const record=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'records.vhd')));
    assert.match(await hover(record,'data <= 1'),/data: integer/u);
    assert.match(await hover(record,'BUSY;'),/type state_t is \(IDLE, BUSY\)/u);
    checks.push('SV/VHDL record and enum declaration hovers plus multiple instances');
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
    const movedUri=vscode.Uri.file(path.join(root,'renamed source.sv'));
    await vscode.workspace.fs.rename(addedUri,movedUri,{overwrite:false});
    await eventually(async()=> {
      const targets=await definitions(caller,'added');
      return targets.length===1 && (targets[0].targetUri??targets[0].uri).toString()===movedUri.toString();
    });
    assert.match(await hover(caller,'added'),/renamed(?: |&nbsp;)source\.sv/u);
    const foreignUri=vscode.Uri.joinPath(vscode.workspace.workspaceFolders[1].uri,'moved.sv');
    await vscode.workspace.fs.rename(movedUri,foreignUri,{overwrite:false});
    await eventually(async()=> (await definitions(caller,'added')).length===0);
    assert.equal(await hover(caller,'added'),'');
    await vscode.workspace.fs.rename(foreignUri,addedUri,{overwrite:false});
    await eventually(async()=> (await definitions(caller,'added')).length===1);
    checks.push('file rename updates definition target and hover; moving across roots removes and restores visibility');
    // Temporary Linux filesystems may not support the desktop trash service.
    await vscode.workspace.fs.delete(addedUri,{useTrash:false});
    await eventually(async()=> (await definitions(caller,'added')).length===0);
    checks.push('created and deleted source files refresh navigation');
    const pinConfig=vscode.Uri.file(path.join(root,'pincheck.json'));
    const before=fs.readdirSync(root).sort();
    const checked=await vscode.commands.executeCommand('hdlToolkit.pinCheck.check',pinConfig);
    assert.equal(checked.state,'checked');
    assert.equal(checked.result.report.pin_count,1);
    const prepared=await vscode.commands.executeCommand('hdlToolkit.pinCheck.prepare',pinConfig);
    assert.equal(prepared.state,'prepared');
    const pinPreview=vscode.Uri.parse(prepared.previewUri);
    const pinDocument=await vscode.workspace.openTextDocument(pinPreview);
    assert.match(pinDocument.getText(),/pins\.xdc/u);
    const pinStat=await vscode.workspace.fs.stat(pinPreview);
    assert.equal(pinStat.type,vscode.FileType.File);
    assert.equal(pinStat.size,Buffer.byteLength(pinDocument.getText(),'utf8'));
    assert.equal(vscode.workspace.fs.isWritableFileSystem(pinPreview.scheme),false);
    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(pinPreview)).toString('utf8'),pinDocument.getText());
    await assert.rejects(vscode.workspace.fs.writeFile(pinPreview,Buffer.from('overwrite')));
    await assert.rejects(vscode.workspace.fs.delete(pinPreview));
    await assert.rejects(vscode.workspace.fs.rename(pinPreview,pinPreview.with({path:'/renamed.md'})));
    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(pinPreview)).toString('utf8'),pinDocument.getText());
    checks.push('pincheck Markdown preview has readable file metadata/content and rejects mutation');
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
    const beforeBlockedFormat=top.getText();
    await assert.rejects(()=>extension.api.formatDocument(top,{tabSize:2,insertSpaces:true}),
      error=>error.code==='untrusted-workspace' && /source was left unchanged/u.test(error.message));
    assert.equal(top.getText(),beforeBlockedFormat);
    checks.push('installed formatter API reports restricted workspace and preserves SV document (notification UI pending)');
    await vscode.commands.executeCommand('hdlToolkit.refreshHierarchy');
    await extension.api.projects.setTop(vhdl.uri,'child_vhdl');
    assert.ok(extension.api.projects.hierarchy(vhdl.uri).length>=1);
    assert.match(extension.api.projects.hierarchy(vhdl.uri)[0].label,/child_vhdl/u);
    const childPath=path.join(root,'child.vhd');
    const childColumn=fs.readFileSync(childPath,'utf8').indexOf('child_vhdl');
    await vscode.commands.executeCommand('hdlToolkit.openProjectLocation',vscode.Uri.file(childPath),0,childColumn);
    assert.equal(fs.realpathSync.native(vscode.window.activeTextEditor.document.uri.fsPath),fs.realpathSync.native(childPath));
    assert.equal(vscode.window.activeTextEditor.selection.active.line,0);
    assert.equal(vscode.window.activeTextEditor.selection.active.character,childColumn);
    await vscode.commands.executeCommand('hdlToolkit.clearTop');
    assert.ok(extension.api.projects.reports().every(item=>item.topDeclarationId===undefined));
    assert.ok(extension.api.projects.hierarchy(vhdl.uri).length>1);
    checks.push('public project refresh/source navigation/clear-top and API top selection update actual VHDL hierarchy without tools; tree mouse UI pending');
    const xdc=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'timing.xdc')));
    assert.equal(xdc.languageId,'xdc');
    const completions=await vscode.commands.executeCommand('vscode.executeCompletionItemProvider',xdc.uri,new vscode.Position(0,3));
    const label=item=>typeof item.label==='string'?item.label:item.label.label;
    assert.ok(completions.items.some(item=>label(item)==='create_clock'));
    const options=await vscode.commands.executeCommand('vscode.executeCompletionItemProvider',xdc.uri,new vscode.Position(1,14));
    assert.ok(options.items.some(item=>label(item)==='-period'));
    assert.match(await hover(xdc,'create_clock'),/Vivado 2024\.2/u);
    checks.push('default-installed offline XDC command/options completion and sourced hover');
    const generationInput={resource:vhdl.uri,declarationName:'child_vhdl',includeCompanionSignals:false};
    const beforeMissingPreview=vscode.workspace.textDocuments.length;
    assert.equal(await extension.api.generation.previewInstantiation({resource:top.uri,declarationName:'importer'}),undefined);
    assert.equal(await extension.api.generation.previewTestbench({resource:top.uri,declarationName:'not_a_declaration'}),undefined);
    assert.equal(vscode.workspace.textDocuments.length,beforeMissingPreview,'Unavailable generation must not create an empty preview');
    checks.push('unavailable SV/name generation returns no empty preview; subsequent VHDL generation remains usable (warning UI pending)');
    const beforeGeneration=fs.readdirSync(root).sort();
    const instance=await extension.api.generation.previewInstantiation(generationInput);
    assert.ok(instance,'VHDL instantiation must work in an ordinary folder without a filelist');
    assert.equal(instance.document.uri.scheme,'untitled');
    assert.match(instance.document.getText(),/entity work\.child_vhdl/u);
    assert.match(instance.document.getText(),/clk\s*=>/u);
    const bench=await extension.api.generation.previewTestbench(generationInput);
    assert.ok(bench);assert.equal(bench.document.uri.scheme,'untitled');
    assert.match(bench.document.getText(),/child_vhdl/u);
    const task=await extension.api.generation.previewSimulationTask(generationInput);
    assert.ok(task);assert.equal(task.startsTask,false);
    assert.equal(task.document.uri.scheme,'untitled');
    assert.match(task.document.getText(),/ghdl/u);
    assert.deepEqual(fs.readdirSync(root).sort(),beforeGeneration);
    checks.push('installed generation API: VHDL instantiation, testbench and task previews without filelists or tools; command picker pending');
    const editedBench='-- User-edited preview\n'+bench.document.getText();
    const benchEdit=new vscode.WorkspaceEdit();
    benchEdit.replace(bench.document.uri,new vscode.Range(bench.document.positionAt(0),
      bench.document.positionAt(bench.document.getText().length)),editedBench);
    assert.equal(await vscode.workspace.applyEdit(benchEdit),true);
    // Keep this save/overwrite fixture outside the indexed roots so its
    // pending watcher refresh cannot invalidate the later UCF preview test.
    const benchOutput=vscode.Uri.file(path.join(path.dirname(root),'user bench.vhd'));
    assert.equal(await extension.api.generation.savePreview(bench,benchOutput),true);
    assert.equal(fs.readFileSync(benchOutput.fsPath,'utf8'),editedBench);
    const sentinel='-- Existing user file must survive\n';
    fs.writeFileSync(benchOutput.fsPath,sentinel);
    assert.equal(await extension.api.generation.savePreview(bench,benchOutput),false);
    assert.equal(fs.readFileSync(benchOutput.fsPath,'utf8'),sentinel);
    const beforeRejectedSave=fs.readdirSync(root).sort();
    assert.equal(await extension.api.generation.savePreview(bench,vscode.Uri.parse('untitled:rejected.vhd')),false);
    assert.deepEqual(fs.readdirSync(root).sort(),beforeRejectedSave);
    checks.push('installed generation API saves edited preview to spaced path, refuses overwrite and unsupported URI; native save dialog pending');
    const ucf=vscode.Uri.file(path.join(root,'pins.ucf'));
    const unselected=await vscode.commands.executeCommand('hdlToolkit.convertUcfToXdc',ucf);
    assert.equal(unselected.state,'preview');
    assert.equal(unselected.preview.conversion.xdc,'');
    assert.equal(unselected.preview.conversion.report.manualCount,1);
    assert.match(unselected.preview.conversion.reportMarkdown,/top.level port/u);
    await extension.api.projects.setTop(vhdl.uri,'child_vhdl');
    const conversion=await vscode.commands.executeCommand('hdlToolkit.convertUcfToXdc',ucf);
    assert.equal(conversion.state,'preview');
    assert.match(conversion.preview.conversion.xdc,/set_property -dict/u);
    assert.match(conversion.preview.conversion.xdc,/PACKAGE_PIN.*L14.*IOSTANDARD.*LVCMOS33/u);
    const output=vscode.Uri.file(path.join(root,'converted.xdc'));
    const saved=await extension.api.constraints.savePreview(vscode.Uri.parse(conversion.preview.xdcDocumentUri),output);
    assert.equal(saved.state,'saved');
    assert.equal(fs.readFileSync(output.fsPath,'utf8'),conversion.preview.conversion.xdc);
    const again=await extension.api.constraints.convertUcfToXdc(ucf);
    assert.equal(again.state,'preview');
    assert.equal((await extension.api.constraints.savePreview(vscode.Uri.parse(again.preview.xdcDocumentUri),output)).state,'existing');
    assert.equal(fs.readFileSync(output.fsPath,'utf8'),conversion.preview.conversion.xdc);
    checks.push('public UCF manual report without top, conversion after explicit top selection; API exclusive save and existing-file refusal (native dialog pending)');
    const wave=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root,'wave.jwave')));
    assert.equal(wave.languageId,'json');
    const jsonEdits=await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider',wave.uri,{tabSize:2,insertSpaces:true});
    assert.ok(jsonEdits.length>0);
    const jsonChange=new vscode.WorkspaceEdit();jsonChange.set(wave.uri,jsonEdits);
    assert.equal(await vscode.workspace.applyEdit(jsonChange),true);
    assert.deepEqual(JSON.parse(wave.getText()),{signal:[{name:'clk',wave:'p...'},{name:'req',wave:'01..'}]});
    checks.push('ordinary .jwave recognition and standard JSON formatting');
    const rendered=await extension.api.waveform.open(wave.uri);
    assert.equal(rendered.surface,'bottom-panel');
    assert.ok(rendered.render?.svg.startsWith('<svg'));
    assert.ok(rendered.render.width>0 && rendered.render.height>0);
    assert.equal(rendered.diagnostics,0);
    const svg=vscode.Uri.file(path.join(root,'wave.svg'));
    assert.equal(await extension.api.waveform.export(wave.uri,'svg',svg),true);
    const exportedSvg=fs.readFileSync(svg.fsPath,'utf8');
    assert.equal(exportedSvg,rendered.render.svg);
    assert.equal(rendered.render.backgroundTransparent,true);
    checks.push('installed bottom waveform Webview renders and API exports SVG without tools (visual and clipboard checks pending)');
    assert.equal(rendered.live,false);
    assert.equal((await extension.api.waveform.toggleLive(wave.uri)).live,true);
    const originalWave=wave.getText();
    const replaceWave=async(text)=>{
      const edit=new vscode.WorkspaceEdit();
      edit.replace(wave.uri,new vscode.Range(wave.positionAt(0),wave.positionAt(wave.getText().length)),text);
      assert.equal(await vscode.workspace.applyEdit(edit),true);
    };
    await replaceWave('{"signal":[{"name":"req","wave":"01..",}],}');
    await eventually(()=>extension.api.waveform.diagnostics(wave.uri).length>0);
    const invalidExport=vscode.Uri.file(path.join(root,'invalid-wave.svg'));
    assert.equal(await extension.api.waveform.export(wave.uri,'svg',invalidExport),false);
    assert.equal(fs.existsSync(invalidExport.fsPath),false);
    const beforeInvalidSva=fs.readdirSync(root).sort();
    const invalidSva=await vscode.commands.executeCommand('hdlToolkit.generateSvaFromWaveform',wave.uri);
    assert.equal(invalidSva.ok,false);
    assert.ok(invalidSva.diagnostics.length>0);
    const invalidSvaExport=await vscode.commands.executeCommand('hdlToolkit.exportSvaFromWaveform',wave.uri);
    assert.equal(invalidSvaExport.ok,false);
    assert.equal(invalidSvaExport.cancelled,false);
    assert.deepEqual(fs.readdirSync(root).sort(),beforeInvalidSva);
    for(const command of ['hdlToolkit.generateSvaFromWaveform','hdlToolkit.exportSvaFromWaveform']) {
      assert.equal(await vscode.commands.executeCommand(command,vhdl.uri),undefined);
    }
    checks.push('public SVA generate/export reject malformed JWave and non-JWave input without creating files; positive interactive sampling pending');
    const actions=await vscode.commands.executeCommand('vscode.executeCodeActionProvider',wave.uri,
      new vscode.Range(wave.positionAt(0),wave.positionAt(wave.getText().length)),vscode.CodeActionKind.QuickFix.value);
    const correction=actions.find(action=>action.edit && action.title.includes('JWave'));
    assert.ok(correction,'A deterministic JWave correction should be offered');
    assert.equal(await vscode.workspace.applyEdit(correction.edit),true);
    assert.deepEqual(JSON.parse(wave.getText()),{signal:[{name:'req',wave:'01..'}]});
    await eventually(()=>extension.api.waveform.diagnostics(wave.uri).length===0
      && extension.api.waveform.reports().some(item=>item.uri===wave.uri.toString() && item.render?.version===wave.version));
    await replaceWave(originalWave);
    await eventually(()=>extension.api.waveform.reports().some(item=>item.uri===wave.uri.toString() && item.render?.version===wave.version));
    checks.push('installed JWave syntax diagnostics, real quick-fix edit and live render recovery');
    const workbench=vscode.workspace.getConfiguration('workbench');
    const previousTheme=workbench.inspect('colorTheme').globalValue;
    try {
      for(const [name,expected] of [['Default Light Modern','light'],['Default Dark Modern','dark']]) {
        await workbench.update('colorTheme',name,vscode.ConfigurationTarget.Global);
        await eventually(()=>extension.api.waveform.reports().some(item=>item.uri===wave.uri.toString() && item.render?.colorTheme===expected));
      }
    } finally {await workbench.update('colorTheme',previousTheme,vscode.ConfigurationTarget.Global);}
    const png=vscode.Uri.file(path.join(root,'wave.png'));
    assert.equal(await extension.api.waveform.export(wave.uri,'png',png),true);
    assert.equal(fs.readFileSync(png.fsPath).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    const pngBytes=fs.readFileSync(png.fsPath);
    assert.equal(pngBytes.toString('ascii',12,16),'IHDR');
    const finalRender=extension.api.waveform.reports().find(item=>item.uri===wave.uri.toString()).render;
    assert.equal(pngBytes.readUInt32BE(16),finalRender.width*2);
    assert.equal(pngBytes.readUInt32BE(20),finalRender.height*2);
    fs.mkdirSync(process.env.HDL_ORDINARY_ARTIFACTS,{recursive:true});
    report.waveformArtifacts={svg:path.join(process.env.HDL_ORDINARY_ARTIFACTS,'wave.svg'),png:path.join(process.env.HDL_ORDINARY_ARTIFACTS,'wave.png')};
    fs.writeFileSync(report.waveformArtifacts.svg,exportedSvg);
    fs.writeFileSync(report.waveformArtifacts.png,pngBytes);
    assert.equal(await extension.api.waveform.export(wave.uri,'png',png),false);
    assert.deepEqual(fs.readFileSync(png.fsPath),pngBytes);
    extension.api.waveform.close(wave.uri);
    checks.push('actual Webview follows isolated light/dark settings and API exports PNG (pixel appearance/clipboard pending)');
    const initializations=await extension.api.projects.initializePreviews(vhdl.uri);
    assert.ok(!extension.api.projects.sources(vhdl.uri).some(source=>source.path.replaceAll('\\','/').includes('/nested-project/')),
      'Parent project scan must not import a separately opened nested workspace');
    for(const preview of initializations) assert.doesNotMatch(preview.content,/nested-project/u);
    const vhdlConfiguration=initializations.find(item=>item.fileName==='vhdl_ls.toml');
    assert.ok(vhdlConfiguration);
    const arrayText=vhdlConfiguration.content.match(/defaultlib\.files = (\[.*\])/u)?.[1];
    const configuredFiles=JSON.parse(arrayText);
    assert.ok(configuredFiles.includes('child with spaces.vhd'));
    for(const item of initializations) {
      assert.equal(item.writesFile,false);
      assert.equal(item.exists,false);
      assert.equal(fs.existsSync(item.targetPath),false);
    }
    checks.push('installed initialization API previews preserve spaced VHDL paths and do not write configuration');
    const nestedFolder=vscode.workspace.workspaceFolders.find(folder=>folder.uri.fsPath.replaceAll('\\','/').endsWith('/nested-project'));
    assert.ok(nestedFolder);
    const hasNestedSources=()=>extension.api.projects.sources(vhdl.uri).some(source=>source.path.replaceAll('\\','/').includes('/nested-project/'));
    assert.equal(vscode.workspace.updateWorkspaceFolders(nestedFolder.index,1),true);
    await eventually(hasNestedSources);
    const expanded=await extension.api.projects.initializePreviews(vhdl.uri);
    assert.ok(expanded.some(preview=>preview.content.includes('nested-project/child.sv')));
    assert.equal(vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders.length,0,{uri:nestedFolder.uri,name:nestedFolder.name}),true);
    await eventually(()=>!hasNestedSources() && extension.api.projects.reports().some(item=>item.root===nestedFolder.uri.toString()));
    const separated=await extension.api.projects.initializePreviews(vhdl.uri);
    for(const preview of separated) assert.doesNotMatch(preview.content,/nested-project/u);
    checks.push('removing and re-adding nested workspace updates parent discovery and initialization previews');
    const doctor=await vscode.commands.executeCommand('hdlToolkit.doctor');
    assert.ok(doctor);
    assert.equal(doctor.workspaceTrusted,vscode.workspace.isTrusted);
    assert.equal(doctor.verible.status,'blocked');
    assert.equal(doctor.vhdlFormatter.status,'available');
    assert.match(doctor.verible.diagnostic,/restriction/u);
    assert.ok(doctor.projects.some(item=>item.status==='missing-tool'));
    checks.push('registered Doctor reports actual restriction and bundled VHDL availability');
    const template=await vscode.commands.executeCommand('hdlToolkit.createSpiWaveTemplate');
    assert.equal(template.isUntitled,true);
    const templateText=template.getText();
    const spiUri=vscode.Uri.file(path.join(root,'generated-spi.jwave'));
    fs.writeFileSync(spiUri.fsPath,templateText);
    const spi=await vscode.workspace.openTextDocument(spiUri);
    await vscode.window.showTextDocument(spi);
    await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider',spiUri);
    await new Promise(resolve=>setTimeout(resolve,2500));
    report.spiDiagnostics=vscode.languages.getDiagnostics(spiUri).map(item=>({message:item.message,code:item.code,source:item.source}));
    assert.ok(!report.spiDiagnostics.some(item=>/schema.*load|load.*schema|schema.*unable|unable.*schema/iu.test(item.message)),
      JSON.stringify(report.spiDiagnostics));
    assert.equal(JSON.parse(templateText).$schema,undefined,'Use the installed file association, not a missing project-relative schema');
    const spiRendered=await extension.api.waveform.open(spiUri);
    assert.ok(spiRendered.render?.svg.startsWith('<svg'));
    extension.api.waveform.close(spiUri);
    checks.push('public SPI template opens as unsaved JSON; saved .jwave uses bundled schema and actual renderer');
    await vscode.commands.executeCommand('workbench.action.closePanel');
    for(const language of ['verilog','systemverilog','vhdl']) {
      const text=language==='vhdl'?'signal flag : bit;':'wire flag;';
      const editing=await vscode.workspace.openTextDocument({language,content:text});
      await vscode.window.showTextDocument(editing,{preview:false,preserveFocus:false});
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      await new Promise(resolve=>setTimeout(resolve,150));
      assert.equal(vscode.window.activeTextEditor?.document,editing,'Comment test editor must be active');
      await vscode.commands.executeCommand('editor.action.commentLine');
      await new Promise(resolve=>setTimeout(resolve,250));
      assert.match(editing.getText(),language==='vhdl'?/^\s*--/u:/^\s*\/\//u);
      await vscode.commands.executeCommand('editor.action.commentLine');
      await new Promise(resolve=>setTimeout(resolve,100));
      assert.equal(editing.getText(),text);
      const brackets=await vscode.workspace.openTextDocument({language,content:''});
      await vscode.window.showTextDocument(brackets);
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      await vscode.commands.executeCommand('type',{text:'('});
      assert.equal(brackets.getText(),'()');
      const snippet=await vscode.workspace.openTextDocument({language,content:''});
      await vscode.window.showTextDocument(snippet);
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      await vscode.commands.executeCommand('editor.action.insertSnippet',{langId:language,name:language==='vhdl'?'Entity':'Module'});
      assert.match(snippet.getText(),language==='vhdl'?/entity entity_name is[\s\S]*end entity entity_name;/u:/module module_name[\s\S]*endmodule/u);
      assert.doesNotMatch(snippet.getText(),/\$\{[0-9]+:/u);
      await vscode.commands.executeCommand('leaveSnippet');
      checks.push(`${language}: installed language comments toggle without changing content, parentheses auto-close and contributed snippet expands`);
    }
    const vivadoRoot=path.join(path.dirname(root),'external-vivado');
    fs.mkdirSync(path.join(vivadoRoot,'rtl'),{recursive:true});
    fs.mkdirSync(path.join(vivadoRoot,'tb'),{recursive:true});
    fs.writeFileSync(path.join(vivadoRoot,'rtl','top.sv'),'module top; child u_child(); endmodule\n');
    fs.writeFileSync(path.join(vivadoRoot,'rtl','child.v'),'module child; endmodule\n');
    fs.writeFileSync(path.join(vivadoRoot,'tb','tb.vhd'),'entity tb is end entity; architecture rtl of tb is begin end architecture;\n');
    fs.writeFileSync(path.join(vivadoRoot,'demo.xpr'),[
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Project Version="7">',
      '  <Configuration><Option Name="Part" Val="xc7a35tcpg236-1"/></Configuration>',
      '  <FileSets>',
      '    <FileSet Name="sources_1" Type="DesignSrcs">',
      '      <Config><Option Name="TopModule" Val="top"/></Config>',
      '      <File Path="$PPRDIR/rtl/top.sv"/>',
      '      <File Path="$PPRDIR/rtl/child.v"/>',
      '    </FileSet>',
      '    <FileSet Name="sim_1" Type="SimulationSrcs">',
      '      <File Path="$PPRDIR/tb/tb.vhd"/>',
      '    </FileSet>',
      '  </FileSets>',
      '</Project>',
      '',
    ].join('\n'));
    const xprUri=vscode.Uri.file(path.join(vivadoRoot,'demo.xpr'));
    const xprDocument=await vscode.workspace.openTextDocument(xprUri);
    await vscode.window.showTextDocument(xprDocument);
    const waitForProject=async(predicate)=>{
      for(let attempt=0;attempt<100;attempt++) {
        if(await predicate())return;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.fail('Vivado project did not bind within ten seconds');
    };
    await waitForProject(()=>vscode.workspace.workspaceFolders?.some(folder=>folder.uri.fsPath===vivadoRoot)??false);
    await waitForProject(()=>{
      const sources=extension.api.projects.sources(xprUri);
      return sources.length===3 && sources.every(source=>source.origin==='vivado-project');
    });
    const vivadoSources=extension.api.projects.sources(xprUri);
    assert.deepEqual(vivadoSources.map(source=>path.relative(vivadoRoot,source.path)).sort(),[
      'rtl/child.v','rtl/top.sv','tb/tb.vhd',
    ]);
    const vivadoContext=extension.api.projects.compilationContext(xprUri);
    assert.ok(vivadoContext);
    assert.equal(vivadoContext.orderedSources.length,3);
    assert.ok(vivadoContext.orderedSources.every(source=>source.origin==='vivado-project'));
    const vivadoReport=extension.api.projects.reports().find(report=>report.root===xprUri.toString().replace(/\/demo\.xpr$/u,''));
    assert.ok(vivadoReport);
    assert.ok(['ready','missing-tool'].includes(vivadoReport.status),
      `Restricted Vivado project status was ${vivadoReport.status}`);
    assert.equal(vivadoReport.sources,3);
    checks.push('opening a Vivado .xpr adds its folder and binds explicit HDL sources without running Vivado (syntax hierarchy waits for a trusted host)');
    await extension.api.projects.clearVivadoProject(xprUri);
    await waitForProject(()=>!extension.api.projects.sources(xprUri).some(source=>source.origin==='vivado-project'));
    const addedIndex=vscode.workspace.workspaceFolders?.findIndex(folder=>folder.uri.fsPath===vivadoRoot)??-1;
    if(addedIndex>=0)assert.equal(vscode.workspace.updateWorkspaceFolders(addedIndex,1),true);
    checks.push('clearing the Vivado binding restores native discovery without deleting project files');
    report.passed=true;
  } catch(error) {report.error=error.stack??String(error);throw error;}
  finally {fs.writeFileSync(process.env.HDL_ORDINARY_OUTPUT,JSON.stringify(report,null,2));}
};
