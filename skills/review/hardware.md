# Hardware review checklist

The `hardware` specialist step reads a change to KiCad files (`.kicad_sch`, `.kicad_pcb`, `.kicad_pro` and the other `*.kicad_*` files, the default of `review.specialistAxes.hardware`). Its job is the checks a machine can settle (KiCad's ERC and DRC, and the pin and EN rules of `scripts/pin-lint.mjs` on the netlist) and flagging what it finds. Whether the schematic and the layout are right stays a person's: schematic review (gate G2) and layout review (gate G3: antenna keep-out, high-current paths, thermal) are never passed by this step. A pull request that triggers it is never merged by auto-merge, since any triggered specialist step needs a person to merge, so say in the summary that G2 and G3 are still open; that is not a finding.

Every command below is one you may run as the reviewer; nothing else writes. kicad-cli writes its report beside the input unless told otherwise, so every report goes to the run's scratch folder `.dev-factory/fw/` with `--output`, from inside the worktree.

## Before the diff

-   The files: `cd <worktree> && git diff --name-only <base>...<sha> -- "*.kicad_*"`. Review only the schematics and boards in that list (and the root schematic of a hierarchy one of them belongs to).
-   Whether kicad-cli is on this machine: `kicad-cli version`. When it is not, say so in the summary and do the netlist and pin checks by reading the files; do not install it.
-   The scratch folder: `cd <worktree> && mkdir -p .dev-factory/fw`.

## ERC and DRC

-   ERC on each changed schematic (the root sheet of its project): `cd <worktree> && kicad-cli sch erc --format json --severity-error --output .dev-factory/fw/<name>.erc.json <path>.kicad_sch`, then read the report. Every violation in it is a finding: High, with the sheet and the item the report names as the file and line (use line 1 of the `.kicad_sch` when the report gives a position, not a line, and quote the position in the note).
-   DRC on each changed board: `cd <worktree> && kicad-cli pcb drc --format json --severity-error --output .dev-factory/fw/<name>.drc.json <path>.kicad_pcb`. Every violation is High. Add `--schematic-parity` when the schematic changed in the same diff, so a board that no longer matches its schematic is caught; a parity error is High too.
-   Warnings are not run by default. When the diff is small, `--severity-warning` in a second run is allowed; a warning is Medium at most.
-   A rule the project turned off or an exclusion it added in the `.kicad_pro` or `.kicad_dru` in this diff, with no reason in the commit: High, flagged for a person.

## The netlist: pins and EN

-   Export it: `cd <worktree> && kicad-cli sch export netlist --format kicadsexpr --output .dev-factory/fw/<name>.net <path>.kicad_sch`.
-   Lint it: `node "${CLAUDE_PLUGIN_ROOT}/scripts/pin-lint.mjs" --worktree <worktree> --netlist .dev-factory/fw/<name>.net`. It finds the ESP32 part, reads its chip from the part name (give `--chip esp32|esp32s3|esp32c3` when it says the chip is not known), and checks every GPIO net against the strapping, flash, PSRAM, USB and input-only rules of [the firmware checklist](firmware.md), plus the EN network: a pull-up (10 kΩ) and a capacitor to ground (1 µF), the RC delay of Espressif's schematic checklist. Add `--psram octal`, `--wifi` or `--usb` when the module or the firmware has them, so the pins they take are judged. Exit 1 means a High finding.
-   Report each of its findings with its severity and `fix`, on the `.kicad_sch` that holds the net (its rule and the net name in the note). A Medium strapping finding on a boot button or a pull that holds the boot level is fine once you have read the net; say so in the summary instead.
-   It only knows the ESP32, ESP32-S3 and ESP32-C3, and only the rules above. The rest of Espressif's checklist (the supply of at least 500 mA, the crystal, the antenna, the decoupling) is G2's; flag anything you notice as Medium with a note for the person, never as a pass.

## Recording

Record once with `qa.mjs review record --worktree <worktree> --axis hardware --head <sha> --summary "..." --findings '<json array>'`. The summary names the kicad-cli version (or that it was not there), the files checked, the chip pin-lint judged against, and that G2 and G3 stay with a person.
