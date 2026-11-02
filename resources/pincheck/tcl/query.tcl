# Usage: -tclargs exact_part owned_output_directory expected_vivado_version token
source [file join [file dirname [info script]] common.tcl]

proc pc_query {} {
    global argv
    if {[llength $argv] != 4} {
        error "Expected part, owned output directory, Vivado release and token"
    }
    lassign $argv part out expected token
    pc_version $expected
    pc_require_commands {
        create_project get_package_pins get_sites list_property
        get_property open_io_design report_property close_project
    }
    pc_assert_owned_output $out $token
    set project_path [file join $out project]
    if {[file exists $project_path]} {
        error "Device query project already exists: $project_path"
    }
    create_project pincheck_device $project_path -part $part
    set_property DESIGN_MODE PinPlanning [current_fileset]
    open_io_design -name pincheck_io
    set meta [open [file join $out device_meta.tsv] w]
    fconfigure $meta -encoding utf-8
    puts $meta "part\t[get_property PART [current_project]]"
    puts $meta "version\t[version -short]"
    close $meta
    set properties [open [file join $out package_properties.tsv] w]
    fconfigure $properties -encoding utf-8
    foreach pin [get_package_pins] {
        set name [get_property NAME $pin]
        foreach property [lsort [list_property $pin]] {
            puts $properties [join [
                list $name $property [pc_clean [get_property $property $pin]]
            ] "\t"]
        }
        set sites [get_sites -quiet -of_objects $pin]
        puts $properties [join [list $name PC_SITES [pc_clean $sites]] "\t"]
    }
    close $properties
    report_property -all [get_parts $part] \
        -file [file join $out part_properties.rpt]
    close_project
}

if {[catch {pc_query} message options]} {
    puts stderr $message
    puts stderr [dict get $options -errorinfo]
    exit 1
}
exit 0
