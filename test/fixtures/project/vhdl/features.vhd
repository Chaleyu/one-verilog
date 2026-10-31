-- 🚀 entity ghost_from_line_comment is
/* architecture ghost_from_block_comment of ghost_from_line_comment is */
library ieee;
use ieee.std_logic_1164.all;

EnTiTy Child IS
  GeNeRiC (
    WIDTH, DEPTH : positive := 8;
    PAIR : positive := (2 + 3) * 4;
    STRING_VALUE : string := "entity fake -- architecture phantom";
    INIT : character := 'x'
  );
  PoRt (
    clk, rst_n : In std_logic;
    data_i : in std_logic_vector(WIDTH - 1 downto 0) := (others => '0');
    data_o : OuT std_logic_vector(WIDTH downto 1)
  );
EnD EnTiTy Child;

entity \CPU Core\ is
  generic (
    LANES : natural := PAIR / 4
  );
  port (
    reset_n : in std_logic;
    q : out std_logic_vector(LANES - 1 downto 0)
  );
end entity \CPU Core\;

ArChItEcTuRe rtl Of work.Child Is
  component LegacyChild
    port (
      a : in std_logic;
      b : out std_logic
    );
  end component;
begin
  u_direct : entity work.Child(rtl)
    port map (
      clk => clk,
      rst_n => rst_n,
      data_i => data_i,
      data_o => open
    );

  u_component : LegacyChild
    port map (
      a => data_i(0),
      b => open
    );

  g_lanes : for lane in 0 to DEPTH - 1 generate
    u_generated : entity work.Child(rtl)
      port map (
        clk => clk,
        rst_n => rst_n,
        data_i => data_i,
        data_o => open
      );
  end generate g_lanes;
end architecture rtl;

architecture alternate of child is
begin
end architecture alternate;

configuration legacy_cfg of child is
  for rtl
    for u_component : LegacyChild
      use entity work.Child(rtl);
    end for;
  end for;
end configuration legacy_cfg;
