import { spawn } from "node:child_process";

const REQUEST_TIMEOUT_MS = 15_000;
const LOG_TIMEOUT_MS = 15_000;
const EXIT_TIMEOUT_MS = 5_000;
const TERMINATE_TIMEOUT_MS = 2_000;

export class LspClient {
  #child;
  #buffer = Buffer.alloc(0);
  #nextId = 1;
  #pending = new Map();
  #messages = [];
  #messageWaiters = [];
  #stderr = "";
  #exitPromise;

  constructor(command, args, cwd) {
    this.#child = spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    this.#child.stdout.on("data", (chunk) => this.#onData(chunk));
    this.#child.stderr.on("data", (chunk) => {
      this.#stderr += chunk.toString("utf8");
    });
    this.#exitPromise = new Promise((resolve, reject) => {
      this.#child.once("error", reject);
      this.#child.once("exit", (code, signal) => {
        for (const pending of this.#pending.values()) {
          pending.reject(new Error(
            `LSP exited before response (code ${String(code)}, signal ${String(signal)}). ${this.#stderr}`,
          ));
        }
        this.#pending.clear();
        resolve({ code, signal });
      });
    });
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.#nextId++;
    const response = new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#send({ jsonrpc: "2.0", id, method, params });
    return withTimeout(
      response,
      timeoutMs,
      `Timed out waiting for LSP ${method}. ${this.#stderr}`,
    );
  }

  notify(method, params) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  async waitForLog(pattern, timeoutMs = LOG_TIMEOUT_MS) {
    const predicate = (message) =>
      message.method === "window/logMessage"
      && pattern.test(message.params?.message ?? "");
    if (this.#messages.some(predicate)) return;
    await new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        this.#messageWaiters = this.#messageWaiters.filter((item) =>
          item !== waiter);
        reject(new Error(
          `Timed out waiting for an LSP log matching ${String(pattern)}. ${this.#stderr}`,
        ));
      }, timeoutMs);
      this.#messageWaiters.push(waiter);
    });
  }

  diagnosticsFor(uri) {
    return this.#messages
      .filter((message) =>
        message.method === "textDocument/publishDiagnostics"
        && message.params?.uri === uri)
      .flatMap((message) => message.params.diagnostics);
  }

  async exited(timeoutMs = EXIT_TIMEOUT_MS) {
    return await withTimeout(
      this.#exitPromise,
      timeoutMs,
      `LSP did not exit after shutdown. ${this.#stderr}`,
    );
  }

  async dispose() {
    if (
      this.#child.exitCode !== null
      || this.#child.signalCode !== null
    ) {
      return;
    }
    this.#child.kill();
    try {
      await this.#waitForTermination("SIGTERM");
      return;
    } catch (gracefulError) {
      this.#child.kill("SIGKILL");
      try {
        await this.#waitForTermination("SIGKILL");
      } catch (forcedError) {
        throw new AggregateError(
          [gracefulError, forcedError],
          `LSP could not be terminated; the child process remains active. ${this.#stderr}`,
        );
      }
    }
  }

  async #waitForTermination(signal) {
    let timeout;
    await withTimeout(
      this.#exitPromise,
      TERMINATE_TIMEOUT_MS,
      `LSP did not terminate after ${signal}. ${this.#stderr}`,
    ).catch((error) => {
      timeout = error;
    });
    if (
      timeout !== undefined
      && this.#child.exitCode === null
      && this.#child.signalCode === null
    ) {
      throw timeout;
    }
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (true) {
      const separator = this.#buffer.indexOf("\r\n\r\n");
      if (separator < 0) return;
      const header = this.#buffer.subarray(0, separator).toString("ascii");
      const match = /^Content-Length:\s*(\d+)$/im.exec(header);
      if (!match) {
        throw new Error(`Invalid LSP frame header: ${header}`);
      }
      const length = Number(match[1]);
      const bodyStart = separator + 4;
      if (this.#buffer.length < bodyStart + length) return;
      const body = this.#buffer
        .subarray(bodyStart, bodyStart + length)
        .toString("utf8");
      this.#buffer = this.#buffer.subarray(bodyStart + length);
      this.#onMessage(JSON.parse(body));
    }
  }

  #onMessage(message) {
    if (message.id !== undefined && message.method !== undefined) {
      this.#send({
        jsonrpc: "2.0",
        id: message.id,
        result: message.method === "workspace/configuration"
          ? (message.params?.items ?? []).map(() => null)
          : null,
      });
      return;
    }
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(JSON.stringify(message.error)));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    this.#messages.push(message);
    const remaining = [];
    for (const waiter of this.#messageWaiters) {
      if (waiter.predicate(message)) waiter.resolve(message);
      else remaining.push(waiter);
    }
    this.#messageWaiters = remaining;
  }

  #send(message) {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.#child.stdin.write(
      `Content-Length: ${String(body.length)}\r\n\r\n`,
      "ascii",
    );
    this.#child.stdin.write(body);
  }
}

function withTimeout(promise, milliseconds, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
