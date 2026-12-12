/** Explain absent declarations without conflating source navigation with static indexing. */
export function declarationUnavailableMessage(
  rootName: string,
  requested: string | undefined,
  nativeIndexUnavailable: boolean,
  trusted: boolean,
): string {
  const selection = requested
    ? `The requested declaration ${requested} is not indexed in ${rootName}.`
    : `No module declarations are indexed in ${rootName}.`;
  if (!nativeIndexUnavailable) {
    return `${selection} Check the declaration name and project source files, save changes, and refresh the static hierarchy.`;
  }
  const recovery = trusted
    ? "Install Verible with Install / Update HDL Tools, or set OneVerilog.verible.path to its executable directory, then refresh the static hierarchy."
    : "Restricted Mode prevents running verible-verilog-syntax. Review Workspace Trust if you want to enable native tools; then install Verible or configure OneVerilog.verible.path and refresh the static hierarchy.";
  return `${selection} Verilog/SystemVerilog generation requires the Verible static index. ${recovery} Built-in source navigation remains available for VHDL syntax-highlighted files, but VHDL generation is not supported.`;
}
