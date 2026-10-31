entity invalid_vhdl is
  port (
    source : in bit;
    sink : out bit
  );
end entity invalid_vhdl;

architecture rtl of invalid_vhdl is
begin
  sink <= source
end architecture rtl;
