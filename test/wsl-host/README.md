# one-verilog Remote-WSL acceptance harness

This package is loaded temporarily by `scripts/run-wsl-host-tests.mjs`.
It runs only when `wsl-host-request.json` is present in a workspace folder and
uses the real product extension in a Remote-WSL extension host.

The runner defaults to FedoraLinux-44 and the installed VS Code server commit.
It can be overridden with:

- `WSL_DISTRO`
- `WSL_CODE_SERVER`
- `WSL_VERIBLE_DIR`
- `WSL_VERIBLE_ARCHIVE`
- `VSCODE_EXECUTABLE`

Run it from Windows with `node scripts/run-wsl-host-tests.mjs --vsix=<final-product.vsix>`.
The default product archive is
`one-verilog-<package version>.vsix`.

The runner copies the existing Remote-WSL UI extension into a run-owned
directory, adds small launcher isolation in that copy, and passes the same
run-owned directory to the Linux server with `--extensions-dir`. The copied
launcher also passes the independently supported `--server-data-dir` argument
with a run-owned data directory. The server continues to reuse the installed
VS Code Server binary, but user data, logs, extension registry, and server
lock/registry state are rooted under this run instead of
`~/.vscode-server`. Its listener is the launcher's ephemeral `127.0.0.1:0`
port with a unique connection token; transient internal IPC socket names are
generated per connection rather than reused from a fixed global test socket.
The copied launcher's download step is disabled and fails with a clear error
if the already-installed server binary is unavailable. It also skips the
global `server-env-setup` script so user environment setup cannot redirect the
test back to shared state.
Product and harness VSIX payloads are safely extracted into versioned
directories under that root. Neither package is installed into, uninstalled
from, or deleted from the user's `~/.vscode-server/extensions`.

If any WSL code-server is already running before the test, the runner refuses
to proceed. It does not assume that process can be redirected to the run-local
data root or safely share the test endpoint.

Successful runs remove their run-local workspace, extension copies, and
temporary cache after verifying an exclusive ownership marker. Failed runs
retain `.research/wsl-host-runs/<id>` for diagnosis and always update
`.research/m6-wsl-host-result.json`. Pass `--keep` to retain successful runs.

Success and failure paths both record Windows Code/wsl processes, WSL server
and language-server processes, and global extensions before and after the run.
Cleanup only signals a process when it can prove ownership with the run's
random token, its unique run path, or an ancestor chain from one of those
objects. Existing processes are checked by PID plus start time and are never
matched with a global process-name kill. Unknown new WSL server/LSP processes
are reported as residual and make cleanup fail without being killed.

The set of candidate remote processes is frozen from sampled launch-time
snapshots. A newly attached extension host that inherits the server nonce is
not killed. Before each remote signal the runner rescans `/proc`, requires the
same PID and start time as the frozen candidate, rechecks run ownership and
baseline exclusion, and aborts all remote signaling if any unclaimed owned
process is present.

Cleanup failure handling can be exercised with real Remote-WSL runs:

- `--cleanup-test=deadline`
- `--cleanup-test=host-result-hang`
- `--cleanup-test=failure`

These scenarios intentionally produce a failed overall result. Inspect
`cleanupTest.expectedFailureObserved`, `cleanupTest.cleanupVerified`,
`cleanup.passed`, process evidence, the phase-specific failure, and the
retained run directory rather than treating the command exit as success.

An abandoned run with a verified ownership marker and persisted frozen claims
can be inspected with:

```text
node scripts/run-wsl-host-tests.mjs --recover-run=<run-id-or-path>
```

Recovery is a dry run unless `--execute-recovery` is also supplied. Execute
mode still refuses the entire signal batch when a server is not dedicated to
the run, an unclaimed run-token process exists, a baseline process appears in
the candidate set, or PID/start-time verification fails. Recovery never deletes
the retained run directory.

The runner refuses to proceed if a product or harness directory already exists
in the user's Remote-WSL extension directory. Those directories are read only
and never overwritten or removed. It also records the full global extension
snapshot before and after the run.

The VHDL missing-tool check points `hdlToolkit.vhdlLs.path` at a nonexistent
run-local executable. A globally installed `vhdl_ls` is recorded but is neither
required to be absent nor stopped.

The host also creates a run-local `.jwave` fixture and exercises the real
bottom-panel Webview bridge. It requires a non-empty rendered SVG with visible
paths, transparent background, resolved theme/contrast evidence, a client
canvas PNG exported to a remote file, an SVG file export, and exclusive-target
rejection without modifying the written files.

SVA coverage is an installed-root class probe. The harness loads
`dist/features/SvaController.js` from the actual installed extension and calls
`generateSvaPreview` and `exportSva` with one explicit invocation containing
clock, edge, period, phase, reset, wrapper, module name, and signal
declarations. This proves that the installed Controller runs in the Remote-WSL
host and can produce an exclusive remote file that parses with the run's real
Linux `verible-verilog-syntax`. It does not prove the global interactive SVA
commands or their QuickPick, InputBox, and Save Dialog flow. The harness does
not monkeypatch `vscode.window` and records
`globalSvaInteractive: "not tested"`.

This does not claim trusted OS clipboard behavior in the remote client. The
host does not use an OS clipboard helper or a mock Webview.

Use `.research/one-verilog-0.6.0-candidate.vsix` with `--vsix` only to validate
the runner/harness. It does not validate the official product package when that
package is known to omit a required runtime module.
