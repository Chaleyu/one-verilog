module top (
    input  logic source,
    output logic sink
);

  child u_child (
      .ingress(source),
      .egress(sink)
  );
endmodule
