# Example profiles

One repository profile per kind of stack, to copy from. Each folder holds what a repository of that kind keeps in its own `.devfactory/`: the settings (`config.json`), the QA profiles (`qa.yaml`) and one task's QA cases in the formats the [QA skill](../skills/qa/SKILL.md) names. The names, ids and addresses are placeholders.

| Folder                                   | Stack                                                                        | Task source   | QA                                                            |
| ---------------------------------------- | ---------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------- |
| [web](web/.devfactory)                   | A web app tested on the host                                                 | GitHub Issues | Playwright (`<slug>.spec.ts`)                                 |
| [mobile](mobile/.devfactory)             | A React Native app on a simulator                                            | Jira          | Maestro (`<slug>.yaml`)                                       |
| [service](service/.devfactory)           | An API and its workers, no screen                                            | Local files   | API and worker cases (`<slug>.api.md`, `.worker.md`)          |
| [compose](compose/.devfactory)           | An app in a docker compose stack                                             | Notion        | Playwright and API cases against the task's own stack         |
| [monorepo](monorepo/.devfactory)         | Apps, services and shared packages                                           | GitHub Issues | Playwright and API cases in one run                           |
| [firmware](firmware/.devfactory)         | ESP32 firmware (ESP-IDF or PlatformIO) on QEMU                               | GitHub Issues | Firmware cases (`<slug>.fw.md`): serial log and JUnit         |
| [mixed-device](mixed-device/.devfactory) | A server on the host beside firmware for two boards (`environment.firmware`) | GitHub Issues | API cases and firmware cases, each in its project's toolchain |
| [machine](machine/config.json)           | The machine layer (`~/.dev-factory/config.json`)                             | -             | -                                                             |

To use one, copy its `.devfactory/` folder into your repository and change the values. In your repository the folder is never committed: the factory writes its `.gitignore` (one `*` line) whenever it writes a setting or starts QA there, and you can add it yourself straight after the copy. The folders here have no `.gitignore` on purpose, so the examples are tracked. The firmware example also holds `docs/device/`, a filled device plan of the kind `/dev-factory:plan --device` writes into a repository (see [Device planning](../docs/reference/tasks.md#device-planning)); it lives beside the profile because it is the repository's own documentation, and its screen link is the one the firmware QA case tests. The QA cases belong under `.devfactory/qa/cases/<KEY>/` and are written by the builder for each task, so the ones here only show the format. Change a setting afterwards with `dev-factory settings`. Every setting is described in the [settings reference](../docs/reference/settings.md#complete-reference).

`test/examples.test.mjs` checks that every example passes `config.mjs validate` and the QA profile reader, and that every option on the settings page is set in at least one example or listed below with its reason, so a new setting cannot ship without an example.

## Not shown

-   `qa.playwrightPath`: machine-only, an absolute path to a package folder on one machine.
-   `mobile.javaHome`: machine-only, an absolute path to a Java install on one machine.
-   `improvement.factoryRepo`: machine-only, an absolute path to a local checkout of the plugin.
