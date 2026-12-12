import { parentPort, workerData } from "node:worker_threads";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { readSlangDesign } from "./SlangDesign";

// Pretty-printed UVM dumps contain more indentation than actual data. Strip
// indentation on physical line breaks only (JSON strings cannot contain them).
async function parseDump(file: string, root: string): Promise<void> {
  const limit = 512 * 1024 * 1024;
  const info = await stat(file);
  if (!info.isFile() || info.size > limit) throw new Error("Slang AST exceeds 512 MiB or is not a regular file.");
  const chunks: Buffer[] = [];
  const stream = createReadStream(file,{ encoding:"utf8", highWaterMark:1024*1024 });
  for await (const block of stream) {
    if (stream.bytesRead > limit) throw new Error("Slang AST exceeds 512 MiB.");
    chunks.push(Buffer.from((block as string).replace(/\n[ \t]+/g,"\n")));
  }
  const compact = Buffer.concat(chunks).toString("utf8");
  chunks.length = 0;
  parentPort?.postMessage(readSlangDesign(compact,root));
}

void parseDump(workerData.file,workerData.root).catch(error => {
  parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) });
});
