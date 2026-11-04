const assert=require('node:assert/strict');
const fs=require('node:fs');
const vscode=require('vscode');
const {activateExtensionFromRoot}=require('../host/assert-extension-root.cjs');

exports.run=async()=>{
  const checks=[];
  const report={passed:false,checks,vscodeVersion:vscode.version,workspaceTrusted:vscode.workspace.isTrusted,installations:[]};
  try {
    const extension=await activateExtensionFromRoot({extensionId:'local.one-verilog',extensionRoot:process.env.HDL_ORDINARY_EXTENSION});
    const api=extension.api.tools;
    assert.equal((await api.status('vhdl-ls')).active,undefined);
    const install=async(version)=>{
      const result=await api.installTools({interactive:false,selections:[{toolId:'vhdl-ls',version}]});
      report.installations.push(result);
      assert.equal(result.outcomes[0].success,true,result.outcomes[0].error);
      assert.equal(result.outcomes[0].changed,true);
      assert.equal((await api.verify('vhdl-ls')).verified,true);
      const active=(await api.status('vhdl-ls')).active;
      assert.equal(active.version,version);
      return active;
    };
    const previous=await install('v0.87.0');
    checks.push('empty cache installs and verifies actual VHDL-LS v0.87.0 from packaged official URL');
    const current=await install('v0.88.0');
    assert.equal((await api.status('vhdl-ls')).rollbackAvailable,true);
    checks.push('online upgrade to actual v0.88.0 retains verified previous version for rollback');
    const executable=previous.executables[0].path;
    const bytes=fs.readFileSync(executable);
    try {
      const corrupted=Buffer.from(bytes);corrupted[corrupted.length-1]^=1;
      fs.writeFileSync(executable,corrupted);
      const refused=await api.rollback('vhdl-ls');
      assert.equal(refused.rolledBack,false);
      assert.ok(refused.diagnostic);
      assert.deepEqual((await api.status('vhdl-ls')).active,current);
      checks.push('corrupted historical executable is rejected without replacing the active version');
    } finally {fs.writeFileSync(executable,bytes);}
    const rollback=await api.rollback('vhdl-ls');
    report.rollback=rollback;
    assert.equal(rollback.rolledBack,true,rollback.diagnostic);
    assert.equal(rollback.from.version,'v0.88.0');
    assert.deepEqual(rollback.installed,previous);
    assert.deepEqual((await api.status('vhdl-ls')).active,previous);
    assert.equal((await api.verify('vhdl-ls')).verified,true);
    checks.push('actual rollback restores verified v0.87.0 receipt and executable');
    report.passed=true;
  }catch(error){report.error=error.stack??String(error);throw error;}
  finally{fs.writeFileSync(process.env.HDL_ORDINARY_OUTPUT,JSON.stringify(report,null,2));}
};
