# Device plan: bedside companion

A battery-powered bedside companion for a child: it plays short voice prompts and stories, shows a picture schedule on a small screen and takes two big buttons and push-to-talk voice. A parent sets it up from a phone. It is a fictional device, filled in to show what `/dev-factory:plan --device` writes; the names and figures are placeholders.

This folder is the architecture of the device, written by `/dev-factory:plan --device` and opened as a draft PR that carries the sign-off label (`plan.signOffLabel`, `needs-signoff` by default). Auto-merge refuses that label, so only a person merges this PR. The tasks built from it are blocked by the sign-off task named in the PR until a person marks that task done.

| File                                       | What it holds                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------ |
| [requirements.yaml](requirements.yaml)     | Every requirement, where it came from, its priority and how it is verified     |
| [adr/](adr/)                               | Two controllers linked by a UART; COBS framing with a CRC-16                   |
| [architecture.md](architecture.md)         | The main and display boards, the people and the update server                  |
| [power_budget.yaml](power_budget.yaml)     | A 2000 mAh cell, three rails, seven consumers                                  |
| [pinmux.yaml](pinmux.yaml)                 | The main board (ESP32-S3, octal PSRAM, Wi-Fi, USB console); lints clean        |
| [pinmux.display.yaml](pinmux.display.yaml) | The display board (ESP32)                                                      |
| [icd/screen-link.md](icd/screen-link.md)   | `IF-LINK`, the UART between the two boards                                     |
| [threat-model.md](threat-model.md)         | STRIDE threats to the link, the updates, the microphone and the stored secrets |

## Sign-off

The person signing off checks, and ticks here before merging:

-   [ ] Every requirement has a source and a verification a run can do (`host-test`, `qemu`, `wokwi`, `hil`), or says `person` on purpose.
-   [ ] Each decision lists the options that were weighed, and the chosen one says why.
-   [ ] The pins are free on the chosen module (no flash, PSRAM or strapping pin used against its rules) and match the schematic, if there is one.
-   [ ] The power budget's figures come from datasheets or measurements, and the headroom is enough for this supply.
-   [ ] Every interface in `icd/` has its framing, timing and error handling, and both ends agree on its pins.
-   [ ] Every threat has a mitigation or an accepted residual risk, including the risks to the people who use the device.
