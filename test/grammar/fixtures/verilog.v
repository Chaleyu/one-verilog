// SYNTAX TEST "source.verilog" "Verilog design, comments, and strings"

module sample;
// <----- storage.type.module.verilog
  // module comment
//^^ comment.line.double-slash.verilog
  reg value = "//literal";
//              ^^ string.quoted.double.verilog - comment.line.double-slash.verilog
endmodule
// <------- storage.type.module.verilog
