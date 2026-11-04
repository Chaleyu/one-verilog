import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInstalledVsixHost} from './vscode-host-vsix.mjs';
import {ACTIVATION_BUDGET_MS} from './run-activation-performance.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const manifest=JSON.parse(readFileSync(path.join(root,'package.json'),'utf8'));
const vsixPath=path.join(root,`${manifest.name}-${manifest.version}.vsix`);
const runId=new Date().toISOString().replace(/[:.]/gu,'-');
const output=path.join(root,'.research',`installed-activation-${runId}.json`);
const report={status:'running',budgetMs:ACTIVATION_BUDGET_MS,warmups:3,sampleCount:30,runs:[]};
mkdirSync(path.dirname(output),{recursive:true});
const save=()=>writeFileSync(output,JSON.stringify(report,null,2)+'\n');
assert.equal(existsSync(output),false);save();
console.log(`Evidence: ${output}`);
try {
  for(let index=0;index<report.warmups+report.sampleCount;index++) {
    const host=createInstalledVsixHost({vsixPath,manifest,expectedSha256:report.vsixSha256,temporaryPrefix:'one-verilog-activation-'});
    report.vsixSha256??=host.sha256;
    const workspace=path.join(host.temporaryRoot,'empty-project');mkdirSync(workspace);
    const resultPath=path.join(host.temporaryRoot,'activation.json');
    const marker=`${runId}-${index}`;
    const result=spawnSync(host.codeExecutable,host.launchArguments({
      extensionTestsPath:path.join(root,'test/performance/activation-host/index.cjs'),workspace,
    }),{cwd:host.temporaryRoot,encoding:'utf8',timeout:60_000,windowsHide:true,
      env:{...process.env,HDL_ACTIVATION_EXTENSION_ROOT:host.extensionRoot,
        HDL_ACTIVATION_WORKSPACE:workspace,HDL_ACTIVATION_OUTPUT:resultPath,HDL_ACTIVATION_MARKER:marker}});
    const evidence=existsSync(resultPath)?JSON.parse(readFileSync(resultPath,'utf8')):undefined;
    const record={index,warmup:index<report.warmups,exitCode:result.status,
      temporaryRoot:host.temporaryRoot,evidence,stderr:result.stderr?.slice(-2000),error:result.error?.message};
    report.runs.push(record);save();
    if(result.status!==null){host.cleanup();record.cleaned=true;save();}
    assert.equal(result.status,0,evidence?.error?.message??result.error?.message??'Host did not finish');
    assert.equal(evidence?.status,'passed');
    assert.equal(evidence.marker,marker);
    assert.equal(evidence.extension.version,manifest.version);
    assert.equal(evidence.workspace.trusted,false,'Ordinary acceptance must not bypass workspace trust');
    console.log(`${index<report.warmups?'warmup':'sample'} ${index+1}: ${evidence.activation.durationMs} ms`);
  }
  const sorted=report.runs.filter(item=>!item.warmup).map(item=>item.evidence.activation.durationMs).sort((a,b)=>a-b);
  report.p95Ms=sorted[Math.ceil(sorted.length*0.95)-1];
  assert.ok(report.p95Ms<=report.budgetMs,`P95 ${report.p95Ms} ms exceeds fixed ${report.budgetMs} ms budget`);
  report.status='passed';
}catch(error){report.status='failed';report.error=error.stack??String(error);throw error;}
finally{save();}
console.log(`P95 ${report.p95Ms} ms / ${report.budgetMs} ms; ${report.sampleCount} samples`);
