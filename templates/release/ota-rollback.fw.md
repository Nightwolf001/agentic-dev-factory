# OTA rollback rehearsal on QEMU

A release rehearsal, never run on a board: the app (image A) takes an update (image B) over QEMU's OpenCores Ethernet, image B
crashes before it confirms itself, and the bootloader must bring image A back. Then image B is offered again, invalidates itself
on purpose (`esp_ota_mark_app_invalid_rollback_and_reboot()`), and image A must be running once more. Copy this file to
`.devfactory/qa/cases/<KEY>/ota-rollback.fw.md` and change the test path and target to the project's.

It needs `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y`, `CONFIG_ETH_USE_OPENETH=y` and `CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK` off in the
build under test: with anti-rollback on, image B's secure version would be written to the emulated eFuses and image A refused, which
is a different rehearsal. Secure Boot and Flash Encryption stay off here; provisioning them on QEMU is a person's rehearsal, because
it signs images and burns (virtual) eFuses, which the guard refuses to every run (see Release gates in the reference). The test
(`pytest_ota_rollback.py`, the project's own) serves image B from the host and prints the `OTA_REHEARSAL:` lines below.

The firmware reboots on purpose, so the serial log shows several boot lines: the case rests on the JUnit report. Run in the fw
container (the `exec` of `.dev-factory/env.json` in front), keeping the log and the exit status:
`bash -c 'mkdir -p .dev-factory/fw && timeout 900 pytest firmware/app/pytest_ota_rollback.py --embedded-services idf,qemu --target esp32 --qemu-extra-args="-nic user,model=open_eth" -s --junitxml=.dev-factory/fw/ota-rollback.xml 2>&1 | tee .dev-factory/fw/ota-rollback.log; exit ${PIPESTATUS[0]}'`

Then `record --case ota-rollback.fw --junit .dev-factory/fw/ota-rollback.xml --log .dev-factory/fw/ota-rollback.log`.

## Expect

-   `OTA_REHEARSAL: image B downloaded, pending verify`
-   `OTA_REHEARSAL: image B crashed before confirming`
-   `OTA_REHEARSAL: rolled back to image A`
-   `OTA_REHEARSAL: image B invalidated itself`
-   `OTA_REHEARSAL: image A running after invalidate`

## Fail

-   `OTA_REHEARSAL: image B confirmed`
-   `esp_ota_mark_app_valid_cancel_rollback failed`

## Heap

-   not measured: a rollback rehearsal reboots on purpose, so no one capture holds the lowest free heap of one boot
