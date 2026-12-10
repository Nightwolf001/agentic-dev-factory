# dev-factory reference: Release gates

Part of the [dev-factory reference](../reference.md).

## Release gates

Some firmware decisions cannot be undone once a device has them: Secure Boot and Release-mode Flash Encryption are written to eFuses, an anti-rollback secure version burns an eFuse bit on every device that installs the update, and an image that left without a security option is in the field. So a firmware release is judged by checks a machine can settle before it may be marked ready, and the decisions only a person can make stay a person's.

A PR is a **release** when `release.label` (default `release`) is on its task or on the PR. The scheduler writes `release` into the run's `run.json` from the task's and the PR's labels; a run never writes `run.json`. For a release:

-   The builder runs the release check in its QA phase and records it with `qa.mjs release record`: the sdkconfig security lint and the `esp-idf-sbom` report, at the committed head.
-   `qa.mjs verify` (and so `build-ready` and ship) refuses the PR while no release check that passed is recorded at its head.
-   Auto-merge refuses it on the same grounds, reading `qa.mjs release status --head <head>`.
-   The firmware review step reads the record and runs the lint again (`skills/review/firmware.md`).

`/dev-factory:release-check [TASK-12]` runs the same checks in an interactive session and records nothing.

### The sdkconfig security lint

`scripts/release-lint.mjs` lints the release configuration: the files in `release.sdkconfig`, merged in that order, or, when it is `null`, every folder (up to four deep) holding `sdkconfig.defaults`, `sdkconfig.defaults.release` or `sdkconfig.release`, those files merged in that order. An option a file leaves out has its Kconfig default. Every finding has a severity on the review scale; a High one fails the check.

| Rule                                       | Kconfig                                                                                                                                                                                                                                                                                                                       | Severity |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `secure-boot`                              | `CONFIG_SECURE_BOOT=y` with `CONFIG_SECURE_BOOT_V2_ENABLED=y` stated (an ESP32 before rev 3 defaults to version 1)                                                                                                                                                                                                            | High     |
| `flash-encryption`                         | `CONFIG_SECURE_FLASH_ENC_ENABLED=y` with `CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE=y` (development mode, the default, can be turned off again over UART)                                                                                                                                                                   | High     |
| `nvs-encryption`                           | `CONFIG_NVS_ENCRYPTION` not turned off (it defaults on with Flash Encryption)                                                                                                                                                                                                                                                 | High     |
| `app-rollback`                             | `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y`                                                                                                                                                                                                                                                                                     | High     |
| `app-confirm`                              | with rollback on, a C or C++ source of the project calls `esp_ota_mark_app_valid_cancel_rollback()`, comments left out (without it every update stays pending and is rolled back on the next reboot). There is no `CONFIRM_BY_APP` Kconfig option: confirming is the app's call                                               | High     |
| `anti-rollback`                            | `CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK=y` (Medium when off); when on, `CONFIG_BOOTLOADER_APP_SECURE_VERSION` stated in the release configuration, so a change to it shows in a diff (High)                                                                                                                                      | Medium   |
| `certificate-bundle`                       | `CONFIG_MBEDTLS_CERTIFICATE_BUNDLE` not turned off (default on); off, each connection must pin its CA, which the PR says                                                                                                                                                                                                      | Medium   |
| `insecure-tls`                             | none of `CONFIG_ESP_TLS_INSECURE`, `CONFIG_ESP_TLS_SKIP_SERVER_CERT_VERIFY`; `insecure-ota`: not `CONFIG_ESP_HTTPS_OTA_ALLOW_HTTP`                                                                                                                                                                                            | High     |
| `jtag`, `insecure-boot`, `uart-bootloader` | none of `CONFIG_SECURE_BOOT_ALLOW_JTAG`, `CONFIG_SECURE_BOOT_INSECURE`, `CONFIG_SECURE_BOOT_ALLOW_ROM_BASIC`, `CONFIG_SECURE_BOOT_ALLOW_UNUSED_DIGEST_SLOTS`, `CONFIG_SECURE_BOOT_ALLOW_SHORT_APP_PARTITION`, `CONFIG_SECURE_BOOT_V2_ALLOW_EFUSE_RD_DIS`, `CONFIG_SECURE_FLASH_UART_BOOTLOADER_ALLOW_ENC`, `_DEC` or `_CACHE` | High     |
| `rom-download`                             | `CONFIG_SECURE_ENABLE_SECURE_ROM_DL_MODE=y` or `CONFIG_SECURE_DISABLE_ROM_DL_MODE=y`                                                                                                                                                                                                                                          | Medium   |
| `release-config`                           | a release configuration exists, and every file `release.sdkconfig` names is there                                                                                                                                                                                                                                             | High     |

Every option name was checked against the ESP-IDF v5.3 Kconfig reference, and the defaults against the v5.4.1 Kconfig files (`CONFIG_MBEDTLS_CERTIFICATE_BUNDLE` default `y`, `CONFIG_NVS_ENCRYPTION` default `y` with Flash Encryption, every insecure option default `n`). Flash Encryption in Release mode disables JTAG by itself, so the JTAG rule is about Secure Boot's own option. `node "${CLAUDE_PLUGIN_ROOT}/scripts/release-lint.mjs" check --worktree <tree> [--sdkconfig F]... [--sbom FILE] [--base REF]` prints `{ok, findings, groups, sbom, secureVersion, reasons, notes}` and exits 1 when not ok; it only reads, so the reviewer may run it.

### The SBOM check

[esp-idf-sbom](https://github.com/espressif/esp-idf-sbom) is not in the ESP-IDF image, so the check installs a pinned release into the `fw` container (`pip install esp-idf-sbom==1.5.0`, gone with the container). From the release build's `project_description.json` it writes an SPDX SBOM into the run's scratch folder and checks it against the NVD, as JSON (the table it prints otherwise is for people):

-   `<exec> esp-idf-sbom create -o .dev-factory/fw/sbom.spdx <dir>/build-release/project_description.json`
-   `<exec> bash -c 'esp-idf-sbom check --format json --no-hint [--vex <file>]... .dev-factory/fw/sbom.spdx > .dev-factory/fw/sbom-check.json'`
-   `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" release record --worktree <worktree> --sbom .dev-factory/fw/sbom-check.json`

`esp-idf-sbom check` exits 1 when it finds a CVE (a `YES` record) and 128 when it fails. `record` reads the report's records: a `YES` fails the check, a `MAYBE` (a CVE whose applicability the tool cannot settle) is a note for a person, and each `EXCLUDED` one is kept with its reason, so the record shows what a VEX file or an exclude list suppressed. The check reaches the NVD from the container, which the sandbox does not cover; with an NVD API key in `NVDAPIKEY` it is faster.

**VEX files are a person's.** A VEX document (`*.openvex.json`, `*.vex.json`, `*.vex.cdx.json`), an `sbom.yml` whose `cve-exclude-list` becomes VEX statements, and a repository's `excluded_cves.yaml` say a CVE does not apply: written by a run, they would silence the check meant to judge it. The edit tools refuse them in every run (the improver, which works on the factory's own files, aside), the shell guard refuses any command that names one and writes (a redirect, `tee`, `cp`, `mv`, `rm`, `sed -i`, an `-o` or `--vex-output`, `esp-idf-sbom vex update`, `git restore`, `checkout` or `rm`), and `record` refuses a report whose `--vex` file is in the run's folder, outside the repository, named otherwise or not committed. A change to a VEX file is reviewed by a person in the PR like any other.

### Secure-version bumps

A change to `CONFIG_BOOTLOADER_APP_SECURE_VERSION` in any `sdkconfig*` file (`sdkconfig`, `sdkconfig.defaults`, `sdkconfig.release`, a PlatformIO `sdkconfig.<env>`, `sdkconfig.json`) burns an eFuse bit on every device that installs the update, from a field of 32 bits on the ESP32 and 16 on the ESP32-S3. It is a person's release decision, release label or not:

-   `qa.mjs verify` refuses a head whose diff against the base changes it, unless the scheduler wrote `secureVersionApproved` into `run.json` because `release.secureVersionLabel` (default `secure-version-approved`) is on the task or the PR.
-   Auto-merge reads the PR's own diff (`gh pr diff`) and refuses the change without that label on the task or the PR; a diff it cannot read is a wait.
-   The factory never adds the label: `tasks.mjs label --add` and `tasks.mjs create --labels` refuse it, and the guard refuses `gh pr create --label` and `gh pr edit --add-label` with it to every factory role (`gh issue` writes and `gh api` writes are refused to them already).

### The QEMU rehearsal

`templates/release/ota-rollback.fw.md` is a fw case for a release rehearsal on QEMU: the app takes an update over QEMU's OpenCores Ethernet (`CONFIG_ETH_USE_OPENETH`), the new image crashes before it confirms itself and the bootloader must bring the old one back; then the new image invalidates itself with `esp_ota_mark_app_invalid_rollback_and_reboot()` and the old one must run again. It runs through pytest-embedded's QEMU service like any QEMU case, with anti-rollback, Secure Boot and Flash Encryption off, and rests on its JUnit report because the firmware reboots on purpose. Copy it into the task's cases and point it at the project's own test.

ESP-IDF's QEMU emulates eFuses (in a file, `qemu_efuse.bin` in the build folder or `idf.py qemu --efuse-file <file>`), encrypted flash and the Secure Boot v2 scheme, so the provisioning workflow can be rehearsed there too without touching a device. That rehearsal signs images and burns eFuses, virtual ones included, and the guard refuses both to every run in every form (`idf.py qemu efuse-burn` is an `efuse-burn`). A person runs it, outside any run, with a key that is not a production key:

1. Build with the release configuration and `CONFIG_SECURE_BOOT_FLASH_BOOTLOADER_DEFAULT=y`, so the signed bootloader is in the QEMU image.
2. `idf.py qemu --efuse-file rehearsal-efuse.bin efuse-burn-key ...` and `efuse-burn ...` in the order Espressif's security enablement workflow gives (Flash Encryption before Secure Boot v2, read protection last).
3. `idf.py qemu --efuse-file rehearsal-efuse.bin monitor`: the device boots, encrypts its flash and verifies its image; then the OTA rollback case above runs against the provisioned image.
4. Throw the eFuse file and the key away.

The guard never sees a real eFuse here: there is no board in the `qemu` environment, and a board's eFuses are a person's (gate G8).

### Signing keys

Signing keys are made and used only by a person (gate G8): the guard already refuses `espsecure sign*` and `generate*`, and `idf.py secure-sign*` and `secure-generate*`, to every role. A run also never reads, copies or names a key file: the file `CONFIG_SECURE_BOOT_SIGNING_KEY` names in the project's `sdkconfig*` files, any `*key.pem` (`secure_boot_signing_key.pem`, `private_key.pem`, `key.pem`), and the key binaries of Flash Encryption, NVS encryption, HMAC and the Digital Signature peripheral (`flash_encryption_key.bin`, `nvs_keys.bin`, `hmac_key.bin`), or a glob that could match one (`*.pem`). The shell guard refuses any command naming one to every factory role, the edit tools refuse writing one, and the Read tool is denied `*.pem` and those key binaries in `settings.factory.json`. A public key or a CA certificate named otherwise (`pub.pem`, `ca_cert.pem`) stays readable. Production keys belong in an HSM or a signing service no run can reach; the factory builds unsigned images and a person signs them.

### Human gates

The decisions the factory never makes, and where each is held:

| Gate | What                                                          | Held by                                                                                            |
| ---- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| G1   | Architecture and ADR sign-off of a device plan                | `plan.signOffLabel`: auto-merge refuses it ([Device planning](tasks.md#device-planning))           |
| G2   | Schematic review                                              | the `hardware` review step only flags; a PR that triggers it is never auto-merged                  |
| G3   | Layout review (antenna keep-out, high-current paths, thermal) | as G2                                                                                              |
| G4   | Any fab, assembly or parts spend                              | nothing in the factory spends money                                                                |
| G5   | Safety (Li-ion charging, mains, thermal)                      | a person's review                                                                                  |
| G6   | RF and certification                                          | a person's review                                                                                  |
| G7   | First-article bring-up                                        | a person, on the bench                                                                             |
| G8   | eFuse and Secure Boot provisioning, production signing        | the shell guard refuses eFuse burns, signing and reading key files ([Signing keys](#signing-keys)) |
| G9   | Promoting an OTA beyond a lab cohort                          | a person, in the OTA service (below)                                                               |
| G10  | A regulatory filing                                           | a person                                                                                           |
| -    | A secure-version bump                                         | `release.secureVersionLabel` ([Secure-version bumps](#secure-version-bumps))                       |

**OTA beyond a lab cohort (G9).** The factory reads a device cohort's crash and reboot rates to validate a fix after a merge (`telemetry.device.cohort`), and never deploys: no factory command uploads a release to an OTA service or moves a cohort, and the device telemetry token is read only by `scripts/device-telemetry.mjs`, which only reads aggregates (give it a read-only key where the service has one). The guard has no pattern for an OTA service's CLI (each service has its own), so the rule is that the factory has no such command, not that a command is refused; a person promotes a release, cohort by cohort, in the service itself.
