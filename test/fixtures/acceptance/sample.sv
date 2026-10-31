package acceptance_pkg;
    typedef enum logic [1:0] {
        IDLE,
        RUN,
        DONE
    } state_t;

    typedef struct packed {
        logic       valid;
        logic [7:0] data;
    } beat_t;

    function automatic logic is_active(input state_t state);
        return state == RUN;
    endfunction
endpackage : acceptance_pkg

interface acceptance_bus (
    input logic clk,
    input logic rst_n
);
    logic       valid;
    logic [7:0] data;

    modport source  (output valid, data, input clk);
    modport monitor (input clk, rst_n, valid, data);
endinterface : acceptance_bus

class acceptance_driver;
    acceptance_pkg::beat_t pending;

    function new();
        pending = '{valid: 1'b0, data: 8'h00};
    endfunction

    task drive(virtual acceptance_bus bus, input acceptance_pkg::beat_t value);
        bus.valid = value.valid;
        bus.data  = value.data;
        @(posedge bus.clk);
    endtask
endclass : acceptance_driver

module acceptance_sv_check (
    input logic       clk,
    input logic       rst_n,
    input logic       valid,
    input logic [7:0] data
);
    import acceptance_pkg::*;

    acceptance_bus bus(clk, rst_n);

    property p_payload_is_known;
        @(posedge clk) disable iff (!rst_n)
            valid |-> !$isunknown(data);
    endproperty

    // SVA operators, labels, and string/comment delimiters are all intentional.
    known_payload: assert property (p_payload_is_known)
        else $error("payload is X/Z: /* and // remain string text */");

    initial begin : drive_bus
        acceptance_driver driver = new();
        driver.drive(bus, '{valid: 1'b1, data: 8'hA5});

        bus_updated: assert (bus.valid === 1'b1)
            else $fatal(1, "driver did not update acceptance_bus.valid");
    end
endmodule : acceptance_sv_check
