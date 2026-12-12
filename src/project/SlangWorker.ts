import { parentPort, workerData } from "node:worker_threads";
import { readSlangDesign } from "./SlangDesign";

// Large compiler dumps must not block the extension host's event loop.
const { text, root }: { text: string; root: string } = workerData;
parentPort?.postMessage(readSlangDesign(text, root));
