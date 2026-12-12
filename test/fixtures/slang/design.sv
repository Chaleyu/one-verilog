interface bus; logic bitdata; modport src(input bitdata); endinterface
module leaf #(parameter WIDTH=8)(input logic [WIDTH-1:0] i, output logic [WIDTH-1:0] o, inout wire z, bus.src a);
 assign o = i;
 if(WIDTH==8) begin: smallpath wire b=a.bitdata; end else begin:wide wire c=z; end
endmodule
module top(input logic [15:0] d, output wire [15:0] q);
wire z; bus b();
wire [7:0] t=d[7:0];
leaf x(.i({d[7:4], d[3:0]}),.o(q[7:0]),.z(z),.a(b));
leaf #(16) y(d,q,z,b);
for(genvar j=0;j<2;j++) begin:g leaf u(t,,z,b); end
leaf v[1:0](d,,z,b);
endmodule

module aliases;
  wire a, b;
  alias a = b;
  black_box ip(a,b);
endmodule

module split(input wire [3:0] hi, lo, output wire [3:0] a, b);
  wire [0:7] bits = {hi,lo};
  wire [7:0] forward = bits;
  assign a = forward[7:4];
  assign b = forward[3:0];
  wire opaque = lo[1] & lo[2];
endmodule
