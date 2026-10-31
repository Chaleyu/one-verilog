library ieee, defaultlib;
use ieee.std_logic_1164.all;
use defaultlib.bus_types.all;

entity top is
  port (
    source_i : in bus_data_t;
    sink_o   : out bus_data_t
  );
end entity top;

architecture rtl of top is
begin
  u_child : entity defaultlib.child
    port map (
      input_i  => source_i,
      output_o => sink_o
    );
end architecture rtl;
