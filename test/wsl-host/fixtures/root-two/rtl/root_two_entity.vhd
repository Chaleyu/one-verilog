entity root_two_entity is
port(
data_i:in bit
);
end entity root_two_entity;

library ieee;
use ieee.std_logic_1164.all;

entity shared_entity is
port(
data_i:in std_logic
);
end entity shared_entity;

architecture rtl of shared_entity is
begin
end architecture rtl;
