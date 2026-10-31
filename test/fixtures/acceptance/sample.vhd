library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

-- Entity comments must not consume the source after them.
entity acceptance_register is
    generic (
        WIDTH       : positive := 8;
        RESET_VALUE : natural  := 0
    );
    port (
        clk      : in  std_logic;
        rst      : in  std_logic;
        enable   : in  std_logic;
        data_in  : in  std_logic_vector(WIDTH - 1 downto 0);
        data_out : out std_logic_vector(WIDTH - 1 downto 0)
    );
end entity acceptance_register;

architecture rtl of acceptance_register is
    constant RESET_VECTOR : std_logic_vector(WIDTH - 1 downto 0) :=
        std_logic_vector(to_unsigned(RESET_VALUE, WIDTH));
begin
    update_register : process (clk)
    begin
        if rising_edge(clk) then
            if rst = '1' then
                -- The comment marker below occurs inside a string, not a comment.
                report "acceptance reset: -- remains string text" severity note;
                data_out <= RESET_VECTOR;
            elsif enable = '1' then
                data_out <= data_in;
            end if;
        end if;
    end process update_register;

    -- Parentheses and index expressions exercise bracket matching.
    -- The process uses scalar literals such as '1' and '0'.
end architecture rtl;
