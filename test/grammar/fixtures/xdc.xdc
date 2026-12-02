// SYNTAX TEST "source.xdc" "XDC Tcl commands and properties"

set_property PACKAGE_PIN AB12 [get_ports {clk}]
# <------------ keyword.other.xdc
#              ^^^^^^^^^^^ support.constant.xdc
#                          ^^^^^^^^^ keyword.other.xdc
# tcl comment
// <----- comment.line.number-sign.xdc
set_property -dict { IOSTANDARD LVCMOS33 } [get_ports {clk}]
# <------------ keyword.other.xdc
#                     ^^^^^^^^^^ support.constant.xdc
