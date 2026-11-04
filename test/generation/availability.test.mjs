import assert from 'node:assert/strict';
import {test} from 'node:test';
import {declarationUnavailableMessage} from '../../dist/generation/availability.js';

test('missing native index identifies tool and actionable installation/configuration recovery',()=>{
  const message=declarationUnavailableMessage('ordinary','dut',true,true);
  assert.match(message,/dut.*ordinary/u);
  assert.match(message,/Install Verible.*Install \/ Update HDL Tools/u);
  assert.match(message,/hdlToolkit.verible.path/u);
  assert.match(message,/VHDL generation.*navigation remain available/u);
});
test('restricted mode explains the trust boundary without claiming the tool is absent',()=>{
  const message=declarationUnavailableMessage('ordinary',undefined,true,false);
  assert.match(message,/Restricted Mode prevents running verible-verilog-syntax/u);
  assert.match(message,/Review Workspace Trust if you want/u);
});
test('missing names in a healthy index do not direct users to reinstall tools',()=>{
  const message=declarationUnavailableMessage('ordinary','renamed_dut',false,true);
  assert.match(message,/renamed_dut.*not indexed/u);
  assert.match(message,/project source files/u);
  assert.doesNotMatch(message,/Install|Trust|Verible/u);
});
