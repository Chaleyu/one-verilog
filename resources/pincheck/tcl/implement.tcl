set out [file normalize [file dirname [info script]]]
source [file join $out common.tcl]

proc pc_implement {} {
    global out part top jobs source_files constraint_files adapter_files
    global expected_port_count expected_vivado
    global port_file binding_file resource_file endpoint_file

    source [file join $out settings.tcl]
    pc_version $expected_vivado

    # Project-mode commands are intentionally probed only after project creation.
    pc_require_commands {create_project}
    set project_path [file join $out project]
    if {[file exists $project_path]} {
        error "Implementation project directory already exists: $project_path"
    }
    create_project pincheck $project_path -part $part
    pc_command_probe [file join $out command-probe-after-project.tsv] {
        add_files set_property update_compile_order create_ip
        generate_target launch_runs wait_on_runs wait_on_run get_runs
    }
    pc_require_commands {
        add_files set_property update_compile_order create_ip
        generate_target launch_runs get_runs
    }

    set_property target_language Verilog [current_project]
    add_files -norecurse $source_files
    set_property top $top [current_fileset]
    set_property STEPS.SYNTH_DESIGN.ARGS.FLATTEN_HIERARCHY none [get_runs synth_1]
    if {$top eq ""} {
        error "Implementation top is empty"
    }

    source [file join $out ips.tcl]
    # Adapter Tcl is user-requested trusted code and is sourced only by Run.
    foreach adapter $adapter_files {
        source $adapter
    }
    if {[llength [get_ips -quiet *]]} {
        report_ip_status -file [file join $out ip_status.rpt]
        foreach ip [get_ips -quiet *] {
            if {[pc_prop $ip IS_LOCKED] eq "1"} {
                error "Locked IP: $ip"
            }
        }
        generate_target all [get_ips -quiet *]
        foreach xci [get_files -quiet *.xci] {
            set_property GENERATE_SYNTH_CHECKPOINT false $xci
        }
    }
    if {[llength $constraint_files]} {
        add_files -fileset constrs_1 -norecurse $constraint_files
    }
    add_files -fileset constrs_1 -norecurse [file join $out pins.xdc]
    set_property PROCESSING_ORDER EARLY [get_files [file join $out pins.xdc]]
    update_compile_order -fileset sources_1

    if {[llength [get_runs -quiet synth_1]] != 1} {
        error "Synthesis run is missing/ambiguous"
    }
    pc_command_probe [file join $out command-probe-after-get-runs.tsv] {
        launch_runs wait_on_runs wait_on_run get_runs
    }
    launch_runs synth_1 -jobs $jobs
    pc_wait_for_run synth_1 "synth_design Complete!" $stage_timeout_seconds
    if {[get_property STATUS [get_runs synth_1]] ne "synth_design Complete!"} {
        error "Synthesis failed: [get_property STATUS [get_runs synth_1]]"
    }
    launch_runs impl_1 -to_step route_design -jobs $jobs
    pc_wait_for_run impl_1 "route_design Complete!" $stage_timeout_seconds
    if {[get_property STATUS [get_runs impl_1]] ne "route_design Complete!"} {
        error "Implementation failed: [get_property STATUS [get_runs impl_1]]"
    }
    open_run impl_1

    pc_require_commands {
        get_cells get_pins get_nets get_ports report_drc
        get_drc_violations report_route_status report_timing_summary
        report_io report_utilization write_checkpoint
    }
    if {[llength [get_cells -hierarchical -filter {IS_BLACKBOX == 1}]]} {
        error "Unresolved black boxes"
    }
    report_drc -file [file join $out drc.rpt]
    set drc [open [file join $out drc.tsv] w]
    fconfigure $drc -encoding utf-8
    set severe 0
    foreach violation [get_drc_violations] {
        set severity [get_property SEVERITY $violation]
        puts $drc [join [
            list [pc_clean $violation] $severity \
                [pc_clean [pc_prop $violation DESCRIPTION]]
        ] "\t"]
        if {[string tolower $severity] in {error {critical warning}}} {
            incr severe
        }
    }
    close $drc
    report_route_status -file [file join $out route_status.rpt]
    report_timing_summary -check_timing_verbose -report_unconstrained \
        -file [file join $out timing_summary.rpt]
    report_io -file [file join $out io.rpt]
    report_utilization -file [file join $out utilization.rpt]
    write_checkpoint -force [file join $out routed.dcp]

    set port_file [open [file join $out ports.tsv] w]
    set binding_file [open [file join $out bindings.tsv] w]
    set resource_file [open [file join $out resources.tsv] w]
    set endpoint_file [open [file join $out endpoints.tsv] w]
    foreach channel [list $port_file $binding_file $resource_file $endpoint_file] {
        fconfigure $channel -encoding utf-8
    }
    if {[llength [get_ports -quiet *]] != $expected_port_count} {
        error "Top-level port coverage differs from schematic"
    }
    source [file join $out assertions.tcl]
    foreach channel [list $port_file $binding_file $resource_file $endpoint_file] {
        close $channel
    }
    set bad_routes [get_nets -hierarchical -filter {
        ROUTE_STATUS == UNROUTED
        || ROUTE_STATUS == PARTIAL
        || ROUTE_STATUS == UNPLACED
        || ROUTE_STATUS == NODRIVER
        || ROUTE_STATUS == ANTENNAS
        || ROUTE_STATUS == CONFLICTS
        || ROUTE_STATUS == ERROR
    }]
    if {[llength $bad_routes]} {
        error "Unrouted/partially routed nets remain"
    }
    if {$severe > 0} {
        error "$severe error/critical-warning DRC violations"
    }
    set marker [open [file join $out implementation.ok] w]
    puts $marker "Vivado=[version -short];Part=$part;Stage=route_design"
    close $marker
    close_project
}

if {[catch {pc_implement} message options]} {
    set failure [open [file join $out failure.txt] w]
    fconfigure $failure -encoding utf-8
    puts $failure $message
    puts $failure [dict get $options -errorinfo]
    close $failure
    puts stderr $message
    exit 1
}
exit 0
