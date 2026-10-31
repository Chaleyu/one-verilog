`timescale 1ns/1ps

module acceptance_counter #(
    parameter integer WIDTH = 8,
    parameter [WIDTH-1:0] RESET_VALUE = {WIDTH{1'b0}}
) (
    input  wire             clk,
    input  wire             rst_n,
    input  wire             enable,
    output reg  [WIDTH-1:0] count,
    output wire             wrapped
);
    // Exercise line comments, indices, and a declared-width local parameter.
    localparam [WIDTH-1:0] LAST = {WIDTH{1'b1}};
    wire [WIDTH-1:0] increment = {{(WIDTH-1){1'b0}}, 1'b1};

    /*
     * A block comment crosses lines so the grammar must close it at the end.
     */
    assign wrapped = enable && (count == LAST);

    always @(posedge clk or negedge rst_n) begin : counter_seq
        if (!rst_n) begin
            count <= RESET_VALUE;
        end else if (enable) begin
            count <= (count == LAST) ? RESET_VALUE : count + increment;
        end
    end

    `ifdef SIMULATION
    initial begin : report_count
        $display("counter string: // and /* stay inside quotation marks");
    end
    `endif
endmodule
