const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const {activateExtensionFromRoot} = require('../host/assert-extension-root.cjs');

exports.run = async () => {
  const checks=[];
  const report={passed:false,checks,vscodeVersion:vscode.version,workspaceTrusted:vscode.workspace.isTrusted};
  try {
    await activateExtensionFromRoot({extensionId:'chale.one-verilog',extensionRoot:process.env.HDL_ORDINARY_EXTENSION});
    assert.equal(vscode.workspace.workspaceFolders,undefined,'Single-file acceptance must have no workspace folder');
    const document=await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(process.env.HDL_ORDINARY_WORKSPACE,'top.sv')));
    assert.equal(document.languageId,'systemverilog');
    const probe=async(doc,needle)=>{
      const position=doc.positionAt(doc.getText().lastIndexOf(needle));
      const definitions=await vscode.commands.executeCommand('vscode.executeDefinitionProvider',doc.uri,position);
      const hovers=await vscode.commands.executeCommand('vscode.executeHoverProvider',doc.uri,position);
      return {definitions:definitions??[],text:(hovers??[]).flatMap(item=>item.contents.map(content=>typeof content==='string'?content:content.value)).join('\n')};
    };
    const local=await probe(document,'clock');
    assert.equal(local.definitions.length,1);
    assert.equal((local.definitions[0].targetUri??local.definitions[0].uri).toString(),document.uri.toString());
    assert.equal(document.offsetAt((local.definitions[0].targetSelectionRange??local.definitions[0].range).start),document.getText().indexOf('clock'));
    assert.match(local.text,/logic clock/u);
    checks.push('no-folder saved SV file: local definition and actual declaration hover without tools');
    const unopened=await probe(document,'child dut');
    assert.equal(unopened.definitions.length,0,'An unowned standalone file must not scan arbitrary neighbouring directories');
    checks.push('single-file boundary: unopened neighbouring module is not represented as a resolved declaration');
    const edit=new vscode.WorkspaceEdit();
    const start=document.getText().indexOf('logic clock');
    edit.replace(document.uri,new vscode.Range(document.positionAt(start),document.positionAt(start+5)),'bit');
    assert.equal(await vscode.workspace.applyEdit(edit),true);
    assert.match((await probe(document,'clock')).text,/bit clock/u);
    checks.push('no-folder saved file: unsaved declaration edits refresh hover');
    const vhdl=await vscode.workspace.openTextDocument({language:'vhdl',content:'entity loose is end entity; architecture rtl of loose is signal value: integer; begin value <= 2; end architecture;'});
    const unsaved=await probe(vhdl,'value');
    assert.equal(unsaved.definitions.length,1);
    assert.equal((unsaved.definitions[0].targetUri??unsaved.definitions[0].uri).toString(),vhdl.uri.toString());
    assert.equal(vhdl.offsetAt((unsaved.definitions[0].targetSelectionRange??unsaved.definitions[0].range).start),vhdl.getText().indexOf('value'));
    assert.match(unsaved.text,/signal value: integer/u);
    checks.push('no-folder untitled VHDL: local definition and declaration hover');
    report.passed=true;
  } catch(error) {report.error=error.stack??String(error);throw error;}
  finally {fs.writeFileSync(process.env.HDL_ORDINARY_OUTPUT,JSON.stringify(report,null,2));}
};
