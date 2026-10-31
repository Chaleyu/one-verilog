module validation_dep (
  input wire source,
  output wire sink
);
  assign sink = ~source;
endmodule
