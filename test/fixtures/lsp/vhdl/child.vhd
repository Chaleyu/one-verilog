library ieee, defaultlib;
use ieee.std_logic_1164.all;

use defaultlib.bus_types.all;

entity child is
  port (
    input_i  : in bus_data_t;
    output_o : out bus_data_t
  );
end entity child;

architecture rtl of child is
begin
  output_o <= input_i;
end architecture rtl;
