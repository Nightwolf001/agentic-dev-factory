# Device plan: FILL-IN device name

FILL-IN two or three sentences: what the device is, who uses it and where.

This folder is the architecture of the device, written by `/dev-factory:plan --device` and opened as a draft PR that carries the sign-off label (`plan.signOffLabel`, `needs-signoff` by default). Auto-merge refuses that label, so only a person merges this PR. The tasks built from it are blocked by the sign-off task named in the PR until a person marks that task done.

| File                                   | What it holds                                                                    |
| -------------------------------------- | -------------------------------------------------------------------------------- |
| [requirements.yaml](requirements.yaml) | Every requirement, where it came from, its priority and how it will be verified  |
| [adr/](adr/)                           | The decisions, one MADR record each                                              |
| [architecture.md](architecture.md)     | The boards, their firmware and what they talk to, as a Mermaid C4 diagram        |
| [power_budget.yaml](power_budget.yaml) | Rails, consumers, typical and peak current, duty cycle and the supply's headroom |
| [pinmux.yaml](pinmux.yaml)             | One board's pins by GPIO number (one `pinmux.<board>.yaml` per further board)    |
| [icd/](icd/)                           | One interface control document per link between boards or to the outside         |
| [threat-model.md](threat-model.md)     | STRIDE threats per asset and interface, with mitigations and residual risk       |

## Sign-off

The person signing off checks, and ticks here before merging:

-   [ ] Every requirement has a source and a verification a run can do (`host-test`, `qemu`, `wokwi`, `hil`), or says `person` on purpose.
-   [ ] Each decision lists the options that were weighed, and the chosen one says why.
-   [ ] The pins are free on the chosen module (no flash, PSRAM or strapping pin used against its rules) and match the schematic, if there is one.
-   [ ] The power budget's figures come from datasheets or measurements, and the headroom is enough for this supply.
-   [ ] Every interface in `icd/` has its framing, timing and error handling, and both ends agree on its pins.
-   [ ] Every threat has a mitigation or an accepted residual risk, including the risks to the people who use the device.
