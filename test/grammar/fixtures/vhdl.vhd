-- SYNTAX TEST "source.vhdl" "VHDL entity, comments, and strings"

entity counter is
-- <----- keyword.language.vhdl
  -- entity comment
--^^ comment.line.double-dash.vhdl
  value := "--literal";
--         ^^ string.quoted.double.vhdl - comment.line.double-dash.vhdl
end entity counter;
-- <--- keyword.language.vhdl
