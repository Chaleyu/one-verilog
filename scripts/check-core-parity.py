"""Compare the Zed files.f path and the compiled VS Code XPR adapter on a common fixture."""
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
LSP = ROOT / "core/crates/hdl-lsp"
sys.path.insert(0, str(LSP / "tests"))
from smoke import Client

BINARY = ROOT / "resources/one-hdl" / ("one-hdl-lsp.exe" if os.name == "nt" else "one-hdl-lsp")
ADAPTER = """
const fs = require("node:fs");
const path = require("node:path");
const { coreInput } = require("./dist/project/CoreProject.js");
const { parseVivadoProject } = require("./dist/project/VivadoProject.js");
const root = process.argv[1];
const xpr = path.join(root, "demo.xpr");
const model = parseVivadoProject(fs.readFileSync(xpr, "utf8"), xpr);
const sources = model.sources.map(s => ({...s, origin: "vivado-project"}));
const saved = {root, status:"ready", diagnostics: model.diagnostics, sources};
console.log(JSON.stringify(coreInput(saved, undefined, model, "design", undefined, 10)));
"""


def inspect(roots, explicit):
    client = Client(str(BINARY))

    def request(method, **params):
        msg = client.wait(client.send(method, params))
        assert "result" in msg, msg
        return msg["result"]

    try:
        request("initialize", capabilities={}, rootUri=None,
                workspaceFolders=[dict(uri=r.as_uri(), name=r.name) for r in roots],
                initializationOptions={"fileLists": []} if explicit else {})
        client.send("initialized", {}, request=False)
        results = []
        for root in roots:
            args = {}
            if explicit:
                args["input"] = json.loads(subprocess.check_output(
                    ["node", "-e", ADAPTER, str(root)], cwd=ROOT))
            report = request("OneHDL/project", rootUri=root.as_uri(), **args)
            top = root / "top.sv"
            doc = {"uri": top.as_uri()}
            client.send("textDocument/didOpen", {"textDocument": dict(
                doc, version=1, languageId="systemverilog", text=top.read_text())}, request=False)
            cursor = dict(textDocument=doc, position=dict(line=1, character=3))
            definition = request("textDocument/definition", **cursor)
            refs = request("textDocument/references", **cursor, context={"includeDeclaration": False})
            if (root / "duplicate.sv").exists():
                assert definition is None, definition
                assert any(e["state"] == "ambiguous" for e in report["edges"]), report
            else:
                assert definition["uri"] == (root / "rtl/leaf.sv").as_uri(), definition
                assert [ref["uri"] for ref in refs] == [top.as_uri()], refs
                assert report["completeness"] == "complete", report["issues"]
                [item] = request("textDocument/prepareCallHierarchy", **cursor)
                [caller] = request("callHierarchy/incomingCalls", item=item)
                assert caller["from"]["uri"] == top.as_uri(), caller
            results.append((report["inputDigest"], report["edges"], definition, refs))
        return results
    finally:
        client.close()


def fixture(root, ambiguous):
    (root / "rtl").mkdir(parents=True, exist_ok=True)
    (root / "top.sv").write_text("module top;\n  leaf #(.W(8)) u();\nendmodule\n")
    (root / "rtl/leaf.sv").write_text("module leaf #(parameter W=4) (); endmodule\n")
    (root / "rtl/nested.f").write_text("leaf.sv\n")
    units = ["rtl/leaf.sv", "top.sv"]
    if ambiguous:
        (root / "duplicate.sv").write_text("module leaf; endmodule\n")
        units.append("duplicate.sv")
    (root / "files.f").write_text("+define+WIDTH=8 +incdir+rtl -f rtl/nested.f\n" +
                                  "\n".join(units[1:]) + "\n")
    (root / "demo.xpr").write_text(
        '<Project><FileSets><FileSet Name="sources_1" Type="DesignSrcs"><Config>'
        '<Option Name="IncludePath" Val="$PPRDIR/rtl"/>'
        '<Option Name="VerilogDefines" Val="WIDTH=8"/></Config>' +
        "".join(f'<File Path="$PPRDIR/{unit}"/>' for unit in units) +
        '</FileSet></FileSets></Project>')


def verify_limits(root):
    root.mkdir()
    limit = 2 * 1024 * 1024
    for i in range(9):
        source = f"module m{i}; endmodule //".encode()
        (root / f"m{i}.sv").write_bytes(source.ljust(limit, b"x"))
    (root / "large.sv").write_bytes(b" " * (limit + 1))
    manifest = root / "files.f"
    manifest.write_text("large.sv\n" + "\n".join(f"m{i}.sv" for i in range(9)))
    client = Client(str(BINARY))
    try:
        client.wait(client.send("initialize", dict(rootUri=root.as_uri(), capabilities={})))
        client.send("initialized", {}, request=False)
        query = dict(rootUri=root.as_uri())
        partial = client.wait(client.send("OneHDL/project", query))["result"]
        assert partial["completeness"] == "partial" and len(partial["declarations"]) == 8
        assert all(any(name in issue and "limit" in issue for issue in partial["issues"])
                   for name in ("large.sv", "m8.sv")), partial["issues"]
        inputs = dict(schema=1, revision=10, target="design",
                      sources=[s for s in partial["sources"] if s["path"] == "m8.sv"])
        changed = client.wait(client.send("OneHDL/project", dict(query, input=inputs)))["result"]
        assert changed["completeness"] == "complete"
        assert [d["name"] for d in changed["declarations"]] == ["m8"]
        print("Per-file and total byte limits, recovery after narrowing the input: OK")
    finally:
        client.close()


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        verify_limits(Path(tmp).resolve() / "limits")
        folders = [Path(tmp).resolve() / name for name in ("设计 A", "设计 B")]
        for duplicate in (False, True):
            for i, folder in enumerate(folders):
                if not folder.exists() or (duplicate and i == 1):
                    fixture(folder, duplicate)
            discovered = inspect(folders, False)
            supplied = inspect(folders, True)
            assert supplied == discovered, (supplied, discovered)
            # With a single XPR, Core now imports it by default. Also verify the
            # original files.f route independently on the very same directories.
            for root in folders:
                (root / "demo.xpr").rename(root / "demo.saved")
            try:
                assert inspect(folders, False) == supplied
            finally:
                for root in folders:
                    (root / "demo.saved").rename(root / "demo.xpr")
            print("Core parity OK, duplicate =", duplicate)
