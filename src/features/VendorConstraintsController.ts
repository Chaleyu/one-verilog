import * as vscode from "vscode";

import {
  generateVendorConstraints,
  type VendorConstraintPort,
  type VendorConstraintVendor,
} from "../constraints/VendorConstraints";
import { indexXdcFiles, type XdcPortConstraint } from "../constraints/XdcIndex";
import type { ProjectWorkspaceController } from "./ProjectWorkspaceController";

const VENDORS: readonly { readonly vendor: VendorConstraintVendor; readonly label: string; readonly detail: string }[] = [
  { vendor: "xilinx", label: "Xilinx / AMD", detail: "XDC pin, IOSTANDARD and create_clock" },
  { vendor: "altera", label: "Altera / Intel", detail: "QSF location + IO_STANDARD, paired SDC" },
  { vendor: "anlogic", label: "Anlogic", detail: "ADC set_pin_assignment, paired SDC" },
  { vendor: "pango", label: "Pango", detail: "PDC set_pin_assignment, paired SDC" },
  { vendor: "microchip", label: "Microchip / Microsemi", detail: "PDC set_io, paired SDC" },
];

/** Generate a vendor-neutral constraint preview from the bound project's XDC. */
export class VendorConstraintsController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];

  public constructor(
    private readonly projects: ProjectWorkspaceController,
    private readonly log: (message: string) => void,
  ) {
    this.subscriptions.push(
      vscode.commands.registerCommand(
        "hdlToolkit.constraints.generateVendor",
        () => this.generate(),
      ),
    );
  }

  public dispose(): void {
    for (const subscription of this.subscriptions.splice(0).reverse()) subscription.dispose();
  }

  private async generate(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined) {
      void vscode.window.showInformationMessage("Open a Verilog/SystemVerilog top-level file first.");
      return;
    }
    const declaration = this.projects.topDeclaration(editor.document.uri);
    if (declaration === undefined) {
      void vscode.window.showInformationMessage("No indexed top-level module is available for this file.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      VENDORS.map((item) => ({ label: item.label, description: item.detail, vendor: item.vendor })),
      { placeHolder: "Select constraint target vendor" },
    );
    if (picked === undefined) return;
    const files = await this.files(editor.document.uri);
    const index = indexXdcFiles(files);
    const byBase = new Map<string, XdcPortConstraint>();
    for (const entry of index.entries) {
      if (!byBase.has(entry.basePort)) byBase.set(entry.basePort, entry);
    }
    const ports: VendorConstraintPort[] = declaration.ports.map((port) => {
      const entry = byBase.get(port.name);
      const clock = entry?.clock?.name !== undefined && entry.clock.periodNs !== undefined
        && Number.isFinite(Number(entry.clock.periodNs)) && Number(entry.clock.periodNs) > 0
        ? { name: entry.clock.name, periodNs: Number(entry.clock.periodNs) }
        : undefined;
      const direction = port.direction === "input" || port.direction === "output" || port.direction === "inout"
        ? port.direction
        : "inout";
      return {
        name: port.name,
        direction,
        pin: entry?.packagePin?.value,
        iostandard: entry?.iostandard?.value,
        clock,
      };
    });
    const result = generateVendorConstraints({
      vendor: picked.vendor,
      design: declaration.name,
      top: declaration.name,
      ports,
    });
    const language = result.format.startsWith("xdc") || result.format.endsWith("sdc") ? "xdc" : "tcl";
    const document = await vscode.workspace.openTextDocument({
      language,
      content: `${result.text}\n`,
    });
    await vscode.window.showTextDocument(document, { preview: true });
    const messages = [
      ...index.diagnostics.map((item) => `${item.path}:${String(item.line)} ${item.message}`),
      ...result.diagnostics.map((item) => `${item.port ?? item.field ?? "constraint"}: ${item.message}`),
    ];
    if (messages.length > 0) {
      this.log(`vendor constraints diagnostics: ${messages.join("; ")}`);
      void vscode.window.showWarningMessage(`Constraint preview generated with ${String(messages.length)} diagnostic(s).`);
    } else {
      this.log(`vendor constraints generated: ${picked.vendor}, ${String(ports.length)} ports`);
    }
  }

  private async files(resource: vscode.Uri): Promise<readonly { path: string; text: string }[]> {
    const paths = new Set(this.projects.vivadoConstraintFiles(resource));
    const workspace = vscode.workspace.workspaceFolders?.find((folder) =>
      resource.fsPath.startsWith(folder.uri.fsPath));
    if (workspace !== undefined) {
      for (const found of await vscode.workspace.findFiles(
        new vscode.RelativePattern(workspace, "**/*.{xdc,sdc}"),
        "**/{node_modules,.git,out,dist,build}/**",
        64,
      )) paths.add(found.fsPath);
    }
    const files: { path: string; text: string }[] = [];
    for (const file of [...paths].sort()) {
      try {
        files.push({ path: file, text: await vscode.workspace.fs.readFile(vscode.Uri.file(file)).then((data) => new TextDecoder().decode(data)) });
      } catch (error) {
        this.log(`unable to read constraint file ${file}: ${String(error)}`);
      }
    }
    return files;
  }
}
