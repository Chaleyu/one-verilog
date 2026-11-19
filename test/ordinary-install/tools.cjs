const assert=require('node:assert/strict');
const fs=require('node:fs');
const vscode=require('vscode');
const {activateExtensionFromRoot}=require('../host/assert-extension-root.cjs');

exports.run=async()=>{
  const checks=[];
  const report={passed:false,checks,vscodeVersion:vscode.version,workspaceTrusted:vscode.workspace.isTrusted};
  try {
    const extension=await activateExtensionFromRoot({extensionId:'chale.one-verilog',extensionRoot:process.env.HDL_ORDINARY_EXTENSION});
    const api=extension.api.tools;
    const initial=await api.status('verible');
    assert.equal(initial.active,undefined);
    const offline=await api.installTools({interactive:false,offline:true,selections:[{toolId:'verible'}]});
    assert.equal(offline.outcomes[0].success,false);
    assert.ok(offline.outcomes[0].error);
    assert.equal((await api.status('verible')).active,undefined);
    checks.push('empty isolated cache: explicit offline install fails clearly and creates no active tool');
    const installed=await api.installTools({interactive:false,selections:[{toolId:'verible'}]});
    report.installation=installed;
    assert.equal(installed.outcomes[0].success,true,installed.outcomes[0].error);
    assert.equal(installed.outcomes[0].changed,true);
    const active=await api.status('verible');
    assert.ok(active.active);
    assert.equal((await api.verify('verible')).verified,true);
    checks.push('explicit online API install from packaged fixed URL verifies actual downloaded Verible archive and cache');
    const repeat=await api.installTools({interactive:false,offline:true,selections:[{toolId:'verible'}]});
    assert.equal(repeat.outcomes[0].success,true);
    assert.equal(repeat.outcomes[0].changed,false);
    checks.push('verified installed tool can be reused offline without replacement');
    const aborted=new AbortController();aborted.abort();
    const cancelled=await api.installTools({interactive:false,signal:aborted.signal,selections:[{toolId:'verible'}]});
    assert.equal(cancelled.cancelled,true);
    assert.deepEqual((await api.status('verible')).active,active.active);
    const rollback=await api.rollback('verible');
    assert.equal(rollback.rolledBack,false);
    assert.ok(rollback.diagnostic);
    assert.deepEqual((await api.status('verible')).active,active.active);
    checks.push('pre-cancelled install and unavailable rollback preserve the verified active version');
    report.passed=true;
  }catch(error){report.error=error.stack??String(error);throw error;}
  finally{fs.writeFileSync(process.env.HDL_ORDINARY_OUTPUT,JSON.stringify(report,null,2));}
};
