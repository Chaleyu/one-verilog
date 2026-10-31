// SYNTAX TEST "source-text.sv" "SystemVerilog module comments and literal slashes"

module sample;
// <----- storage.type.module.sv
  // module comment
//^^ comment.line.sv
  string value = "//literal";
//                ^^ string.quoted.double.sv - comment.line.sv
endmodule
// <------- storage.type.module.sv
