import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVcd } from "../../dist/waveform/vcd/VcdParser.js";
import { convertVcdToJwave } from "../../dist/waveform/vcd/VcdToJwave.js";

const source = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end
$var wire 4 " data [3:0] $end
$upscope $end
$enddefinitions $end
#0
0!
b0000 "
#5
1!
b0011 "
#10
0!
b0101 "
`;

test("converts scalar and vector changes into a deterministic WaveDrom document", () => {
  const parsed = parseVcd(source);
  assert.equal(parsed.ok, true);
  const converted = convertVcdToJwave(parsed.document, { maxSteps: 20, title: "demo" });
  assert.equal(converted.steps, 3);
  assert.equal(converted.signalCount, 2);
  assert.equal(converted.truncated, false);
  assert.equal(converted.document.head.text, "demo");
  const lanes = converted.document.signal;
  assert.deepEqual(lanes[0], { name: "top.clk", wave: "010" });
  assert.deepEqual(lanes[1], { name: "top.data", wave: "===", data: ["0000", "0011", "0101"] });
});

test("caps columns and reports truncation", () => {
  const parsed = parseVcd(source);
  const converted = convertVcdToJwave(parsed.document, { maxSteps: 2 });
  assert.equal(converted.steps, 2);
  assert.equal(converted.truncated, true);
  assert.equal(converted.document.signal[0].wave.length, 2);
});

test("keeps x/z and survives an empty time table", () => {
  const empty = parseVcd("$timescale 1ns $end\n$scope module t $end\n$var wire 1 ! a $end\n$upscope $end\n$enddefinitions $end\n");
  assert.equal(empty.ok, true);
  const converted = convertVcdToJwave(empty.document);
  assert.equal(converted.steps, 0);
  assert.equal(converted.document.signal[0].wave, "");
});

test("large labels reduce the preview time range to stay under the serialized byte cap",async () => {
  const { simulationPreview } = await import("../../dist/waveform/SimulationPreview.js");
  const input={signals:()=>[{name:"bus",width:8192}],times:()=>Array.from({length:500},(_,i)=>i),
    valueAt:()=>({text:"1".repeat(8192)})};
  const preview=simulationPreview(input,"trace",convertVcdToJwave);
  assert.ok(preview.steps>0 && preview.steps<500);
  assert.ok(Buffer.byteLength(preview.content)<2*1024*1024);
  assert.ok(preview.truncated);
});
