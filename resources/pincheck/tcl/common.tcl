# Any absent or ambiguous evidence must remain a failure.
proc pc_version {expected} {
    if {$expected ni {2021.1 2021.2 2023.2 2025.2 2026.1}} {
        error "Unsupported target Vivado release: $expected"
    }
    set actual [version -short]
    if {$actual ne $expected} {
        error "Vivado $expected required; found $actual"
    }
    return $actual
}

proc pc_command_resolution {command} {
    if {[llength [info commands $command]] > 0} {
        return "direct"
    }
    if {![catch {
        uplevel #0 [list $command -help]
    } message options]} {
        return "callable"
    }
    return "unavailable"
}

proc pc_require_commands {commands} {
    foreach command $commands {
        if {[pc_command_resolution $command] eq "unavailable"} {
            error "Required Vivado command unavailable: $command"
        }
    }
}

proc pc_command_probe {path commands} {
    set channel [open $path w]
    fconfigure $channel -encoding utf-8
    puts $channel "command\tinfo_available\tcallable\tresolution"
    foreach command $commands {
        set info_available [expr {
            [llength [info commands $command]] > 0
        }]
        set resolution [pc_command_resolution $command]
        puts $channel [join [
            list $command $info_available \
                [expr {$resolution ne "unavailable"}] $resolution
        ] "\t"]
    }
    close $channel
}

proc pc_assert_owned_output {out token} {
    if {![file isdirectory $out]} {
        error "Owned output directory is missing: $out"
    }
    set claim [file join $out .one-verilog-pincheck-owner]
    if {![file isfile $claim]} {
        error "Owned output claim is missing: $claim"
    }
    set channel [open $claim r]
    set read_code [catch {read $channel} actual]
    close $channel
    if {$read_code != 0} {
        error "Unable to read owned output claim: $claim"
    }
    set actual [string trim $actual]
    if {$actual ne $token} {
        error "Owned output token mismatch: $out"
    }
}

proc pc_resolve_wait_command {} {
    foreach command {wait_on_runs wait_on_run} {
        if {[pc_command_resolution $command] ne "unavailable"} {
            return $command
        }
    }
    error "No callable wait_on_runs/wait_on_run command in this Vivado release"
}

proc pc_wait_for_run {name expected timeout_seconds} {
    global out
    if {
        ![string is integer -strict $timeout_seconds]
        || $timeout_seconds <= 0
    } {
        error "Run wait timeout must be a positive integer"
    }
    set method [pc_resolve_wait_command]
    set started [clock seconds]
    if {$method eq "wait_on_runs"} {
        set timeout_minutes [expr {
            int(ceil(double($timeout_seconds) / 60.0))
        }]
        set invocation [
            list wait_on_runs -timeout $timeout_minutes \
                -exit_condition ALL $name
        ]
    } else {
        # The 2026.1 singular spelling is a lazy compatibility alias. Its
        # documented example uses the run argument without legacy-only options.
        set invocation [list wait_on_run $name]
    }
    set code [catch {uplevel #0 $invocation} message options]
    set runs [get_runs -quiet $name]
    if {[llength $runs] != 1} {
        error "Run is missing/ambiguous after $method: $name"
    }
    set status [get_property STATUS [lindex $runs 0]]
    set elapsed [expr {[clock seconds] - $started}]
    set report_path [file join $out run-wait.tsv]
    set existed [file exists $report_path]
    set report [open $report_path a]
    fconfigure $report -encoding utf-8
    if {!$existed} {
        puts $report "run\texpected\tmethod\tattempts\telapsed_seconds\tstatus"
    }
    puts $report [join [
        list $name $expected $method 1 $elapsed $status
    ] "\t"]
    close $report
    if {$code != 0} {
        error "$method failed for $name: $message"
    }
    if {$status ne $expected} {
        error "Run $name completed without expected status: $status"
    }
    return $status
}

proc pc_clean {value} {
    return [string map [list "\t" " " "\n" " " "\r" " "] $value]
}

proc pc_prop {object property} {
    if {[lsearch -exact [list_property $object] $property] < 0} {
        return ""
    }
    return [get_property $property $object]
}

proc pc_exact_port {name} {
    set found {}
    foreach port [get_ports -quiet *] {
        if {[get_property NAME $port] eq $name} {
            lappend found $port
        }
    }
    if {[llength $found] != 1} {
        error "Missing/ambiguous port: $name"
    }
    return [lindex $found 0]
}

proc pc_port {name ball direction standard} {
    global port_file
    set port [pc_exact_port $name]
    set actual_ball [get_property PACKAGE_PIN $port]
    set raw_direction [string toupper [get_property DIRECTION $port]]
    set direction_map [dict create \
        IN input OUT output INOUT inout \
        INPUT input OUTPUT output]
    if {![dict exists $direction_map $raw_direction]} {
        error "Unknown port direction: $raw_direction"
    }
    set actual_direction [dict get $direction_map $raw_direction]
    set actual_standard [pc_prop $port IOSTANDARD]
    puts $port_file [join [
        list $name $actual_ball $actual_direction $actual_standard
    ] "\t"]
    if {$actual_ball ne $ball || $actual_direction ne $direction} {
        error "Port/ball/direction mismatch: $name"
    }
    if {$standard ne "" && $actual_standard ne $standard} {
        error "IOSTANDARD mismatch: $name"
    }
}

proc pc_clock {name period port_name} {
    set clocks [get_clocks -quiet $name]
    if {[llength $clocks] != 1} {
        error "Missing/ambiguous schematic clock: $name"
    }
    set clock [lindex $clocks 0]
    set actual_period [get_property PERIOD $clock]
    if {[catch {
        set period_matches [
            expr {abs(double($actual_period) - double($period)) <= 0.000001}
        ]
    } message]} {
        error "Clock period is not numeric: $name actual=$actual_period expected=$period"
    }
    if {!$period_matches} {
        error "Clock period mismatch: $name actual=$actual_period expected=$period"
    }
    set port [pc_exact_port $port_name]
    set port_clocks [get_clocks -quiet -of_objects $port]
    if {[lsearch -exact $port_clocks $clock] < 0} {
        error "Clock $name is not attached to port $port_name"
    }
}

proc pc_exact_cell {name} {
    set found {}
    foreach cell [get_cells -hierarchical -quiet *] {
        if {[get_property NAME $cell] eq $name} {
            lappend found $cell
        }
    }
    if {[llength $found] != 1} {
        error "Required IP instance missing/ambiguous: $name (preserve hierarchy)"
    }
    return [lindex $found 0]
}

proc pc_bind {interface name pattern} {
    global binding_file
    set cell [pc_exact_cell $name]
    set ref [get_property REF_NAME $cell]
    set original [pc_prop $cell ORIG_REF_NAME]
    if {
        ![string match $pattern $ref]
        && ![string match $pattern $original]
    } {
        error "IP reference mismatch: $name $ref $original"
    }
    puts $binding_file [join [list $interface $name $ref $original] "\t"]
}

proc pc_resource {interface parent pattern minimum} {
    global resource_file
    set count 0
    foreach cell [get_cells -hierarchical -quiet *] {
        set name [get_property NAME $cell]
        if {[string first "$parent/" $name] != 0} {
            continue
        }
        if {[string match $pattern [get_property REF_NAME $cell]]} {
            set loc [pc_prop $cell LOC]
            if {$loc eq ""} {
                error "Unplaced required primitive: $name"
            }
            incr count
            puts $resource_file [join [
                list $interface $name [get_property REF_NAME $cell] $loc
            ] "\t"]
        }
    }
    if {$count < $minimum} {
        error "Required primitive $pattern under $parent: $count < $minimum"
    }
}

proc pc_endpoint {interface port_name pin_name ref_pattern expected_loc} {
    global endpoint_file
    set found {}
    foreach pin [get_pins -hierarchical -quiet *] {
        if {[get_property NAME $pin] eq $pin_name} {
            lappend found $pin
        }
    }
    if {[llength $found] != 1} {
        error "Endpoint missing/ambiguous: $pin_name"
    }
    set pin [lindex $found 0]
    set cell [get_cells -quiet -of_objects $pin]
    if {
        [llength $cell] != 1
        || ![string match $ref_pattern [get_property REF_NAME $cell]]
    } {
        error "Endpoint primitive mismatch: $pin_name"
    }
    set loc [pc_prop $cell LOC]
    if {$loc eq "" || ($expected_loc ne "" && $loc ne $expected_loc)} {
        error "Endpoint location mismatch: $pin_name $loc"
    }
    set port [pc_exact_port $port_name]
    set port_nets [get_nets -quiet -segments -of_objects $port]
    set pin_nets [get_nets -quiet -segments -of_objects $pin]
    set connected 0
    foreach net $port_nets {
        if {[lsearch -exact $pin_nets $net] >= 0} {
            set connected 1
        }
    }
    if {!$connected} {
        error "Port $port_name is not connected to package-facing pin $pin_name"
    }
    puts $endpoint_file [join [
        list $interface $port_name $pin_name \
            [get_property REF_NAME $cell] $loc
    ] "\t"]
}
