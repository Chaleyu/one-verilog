// Minimal registry stub for testing the macro call site without a UVM dependency.
`define uvm_component_utils(T) typedef T registered_type;
`define FIELD(prefix, suffix=count) int prefix``_``suffix;
`define DECLARE(name) `FIELD(name)
package types_pkg;
  class base_driver;
    `DECLARE(payload)
    virtual task run(); payload_count++; endtask
  endclass
  class driver extends base_driver;
    `uvm_component_utils(driver)
    function int count(); return super.payload_count; endfunction
  endclass
endpackage
module bench;
  import types_pkg::*;
  driver d;
  initial begin d = new; d.run(); end
endmodule
