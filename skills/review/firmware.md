# Firmware review checklist

The `firmware` specialist step reads an ESP32 change (ESP-IDF or PlatformIO) for the mistakes that build, pass a host test and still reset, hang or brick the device. It runs after standards when the diff touches a file in `review.specialistAxes.firmware` (`sdkconfig*`, `partitions*.csv`, `Kconfig*`, `platformio.ini`, `idf_component.yml` and pin headers by default) or a C or C++ source or header (`.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hh`, `.hpp`, `.ino`) under the firmware QA profile's `firmwareGlobs` (`firmware/**` unless the repository's `.devfactory/qa.yaml` says otherwise). Apply only this checklist, to the files that triggered it and the code they call. Every finding needs a file and a line, like any other step.

## Before the diff: what the change runs on

-   The firmware projects, in a repository that also holds a server or an app: `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get environment.firmware` lists each project's folder, type and own settings (its `idf.version` over the repository's). Judge each changed file against the project whose folder holds it, and run a project's build or host tests behind its own `firmware["<folder>"].exec` in `.dev-factory/env.json`, naming its folder (`idf.py -C <folder> build`, `pio test -d <folder> -e native`).
-   The pinned IDF version: `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get environment.idf.version`. When it prints `null`, read the `idf` dependency in `idf_component.yml`, or for PlatformIO the `platform = espressif32@...` line in `platformio.ini`, and say in the summary which one you judged against. With no pin anywhere, say so; that is not a finding of this step.
-   The chip: `CONFIG_IDF_TARGET` in `sdkconfig` or `sdkconfig.defaults`, `environment.qemu.target`, or the `board` in `platformio.ini`.
-   What `sdkconfig` turns on that the pins depend on: `grep -n "CONFIG_SPIRAM\|CONFIG_ESP_CONSOLE\|CONFIG_TINYUSB\|CONFIG_ESP_TASK_WDT" <worktree>/sdkconfig*`.

For a claim about an API you are unsure of, read the IDF documentation for the pinned version through `context7` and cite what it says: when `node "${CLAUDE_PLUGIN_ROOT}/scripts/config.mjs" get context7.libraries` lists an IDF index (such as `/websites/espressif_projects_esp-idf_en_release-v5_5_esp32s3`), query that id directly rather than resolving one. Do not judge an API against the newest IDF when the project pins an older one.

## Task watchdog

-   A task that subscribes with `esp_task_wdt_add` and then loops with a path that never calls `esp_task_wdt_reset` within the timeout: High (the device resets in the field).
-   A task that deletes itself, or returns, while still subscribed, with no `esp_task_wdt_delete` first: High.
-   A task loop that never blocks (no `vTaskDelay`, no blocking queue, semaphore or event-group wait with a timeout) on a busy path: High. It starves the idle task of its core, which the idle-task watchdog reports.
-   The task watchdog turned off in a committed `sdkconfig` or `sdkconfig.defaults` (`CONFIG_ESP_TASK_WDT_EN` or `CONFIG_ESP_TASK_WDT_INIT` not set, or `CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU*` removed) with no reason in the commit: High. Its timeout raised, or `CONFIG_ESP_TASK_WDT_PANIC` turned off, with no reason: Medium.
-   `esp_task_wdt_init` called with the pre-5.0 arguments (a timeout and a panic flag) on IDF 5.0 or later, which takes an `esp_task_wdt_config_t`: Critical (it does not build).

## Unchecked `esp_err_t`

-   The `esp_err_t` of an `esp_*`, `nvs_*`, `gpio_*`, `i2c_*`, `spi_*`, `uart_*` or other driver call ignored, when the code then uses what the call should have produced (a handle, a buffer, a configured pin): High. Ignored where nothing depends on it: Medium.
-   `ESP_ERROR_CHECK` around a call that can fail for a reason outside the code (a network, a sensor that is absent, a full NVS partition, an OTA image, a peer that does not answer) on a path that runs after start-up: High, because it aborts and the device reboots, often in a loop. `ESP_RETURN_ON_ERROR`, `ESP_ERROR_CHECK_WITHOUT_ABORT` or handling the code are the fixes. `ESP_ERROR_CHECK` at start-up on a call that fails only on a programming error is fine.
-   `nvs_flash_init` whose `ESP_ERR_NVS_NO_FREE_PAGES` or `ESP_ERR_NVS_NEW_VERSION_FOUND` is not handled (erase, then init again) on a new code path: Medium.

## FreeRTOS stack sizes

ESP-IDF's FreeRTOS counts the stack depth of `xTaskCreate`, `xTaskCreatePinnedToCore` and `xTaskCreateStatic` in bytes, not in words as upstream FreeRTOS does, and `uxTaskGetStackHighWaterMark` reports bytes too. The Arduino framework on ESP32 is ESP-IDF underneath, so the same holds there.

-   A new or changed task stack under 1024: High. It is almost always a size in words carried over from another FreeRTOS port, and too small for nearly any task here.
-   A task that logs, formats with `printf` or `snprintf` (floats especially), or runs TLS, HTTP or JSON parsing, given under 3072 bytes with no measured high-water mark in the commit or the QA evidence: Medium.
-   A stack size lowered with no high-water mark (`uxTaskGetStackHighWaterMark`) quoted to justify it: Medium. A new task whose size has no note on how it was chosen: Low.
-   A large array or struct (more than about 512 bytes) declared on a task's stack instead of static or heap: Medium.

## ISR safety

Interrupt handlers include GPIO ISRs, handlers given to `esp_intr_alloc`, and driver callbacks that run in interrupt context (a GPTimer `on_alarm`, a PCNT watch point, an RMT or I2S done callback). An `esp_timer` callback runs in a task unless it was created with `ESP_TIMER_ISR` dispatch; only then do these rules apply to it.

-   A handler registered with `ESP_INTR_FLAG_IRAM` (directly, or through `gpio_install_isr_service(ESP_INTR_FLAG_IRAM)`), or under an `*_ISR_IRAM_SAFE` or `*_CTRL_FUNC_IN_IRAM` option, that is not `IRAM_ATTR`, or that calls a function that is not: High. It runs while the flash cache is off (during a flash or NVS write) and panics with a cache error. Constant data it reads must be `DRAM_ATTR`.
-   `ESP_LOGx`, `printf`, `puts` or any formatted output in a handler: High. `ESP_DRAM_LOGx` and `ESP_EARLY_LOGx` are the ones allowed there.
-   A blocking call in a handler (`vTaskDelay`, a queue, semaphore or mutex call without `FromISR`, `malloc` or `free`, an I2C or SPI transaction, anything that waits): High.
-   A `FromISR` call whose `pxHigherPriorityTaskWoken` is passed as `NULL` or ignored, with no `portYIELD_FROM_ISR` at the end when it was set: Medium (the woken task waits for the next tick).
-   State shared between a handler and a task with no `volatile` and no `portENTER_CRITICAL_ISR` / `portENTER_CRITICAL` on the same spinlock: High when a torn or stale read changes behaviour, Medium otherwise.
-   Floating-point arithmetic in a handler on an Xtensa chip (ESP32, ESP32-S2, ESP32-S3): High.

## API against the pinned IDF version

-   A call, header or Kconfig option that does not exist in the pinned version (newer than the pin, or removed before it): Critical (it does not build). Settle it with a build in the toolchain container (`idf.py build`, `pio run`) when in doubt; that is allowed to you.
-   A legacy driver and its new driver for the same peripheral in one build (for example `driver/i2c.h` beside `driver/i2c_master.h`, legacy `driver/adc.h` beside `esp_adc/adc_oneshot.h`, `driver/rmt.h` beside `driver/rmt_tx.h`): High. IDF refuses the mix when the drivers start, at boot.
-   New code on a driver the pinned version marks deprecated (the legacy I2C driver from IDF 5.2, which added `i2c_master.h`; the legacy ADC and RMT drivers from IDF 5.0): Medium, with the replacement named. Check the deprecation against the pinned version's documentation or migration guide, not from memory.
-   A component in `idf_component.yml` added or bumped to a version whose `idf` requirement excludes the pinned IDF: Critical. A dependency left unpinned (`*`, or no version) on a new line: Medium.

## Strapping pins, flash and PSRAM pins, and other reserved pins

A pin is judged by the chip the project targets. For any chip or module not named here, check the pin against the strapping table and the pin list of that chip's datasheet and module datasheet, and say in the summary that you did; do not invent a rule.

Run the pin-map linter first: `node "${CLAUDE_PLUGIN_ROOT}/scripts/pin-lint.mjs" --worktree <worktree>`. It reads every `pinmux*.yaml` of a device plan, the `-D` pin flags of each `platformio.ini` environment and the GPIO defines of the pin headers (`pins*.h`, `*_pins.h`, `board*.h`, `pinmap*.h`), takes the chip, PSRAM, Wi-Fi and USB console from the pin map or the nearest `sdkconfig`, and prints JSON findings with a rule, a pin, a severity, a file and line and a `fix`, for the rules below (exit 1 on a High one). Report each finding that touches the diff as a finding of this step, at its severity. Its `notes` say which files it could not judge (a chip it does not know: give `--chip esp32|esp32s3|esp32c3`); a pin in a file it does not read (a `.c` file, a header named otherwise: `--header <file>` reads one) is yours to check by hand against the list below. It reads a define with a bare number only under a name that looks like a pin, so it can miss one; it does not replace reading the diff.

-   A strapping pin used as an output, given a pull, or wired to something that can hold it at a level during reset, with no note in the commit that the boot level stays right: High. ESP32: GPIO0, 2, 5, 12 and 15. ESP32-S3: GPIO0, 3, 45 and 46. ESP32-C3: GPIO2, 8 and 9. On ESP32, GPIO12 high at reset selects 1.8 V flash and stops a 3.3 V flash module from booting.
-   ESP32 GPIO6 to 11 (the SPI flash) used for anything: High. ESP32 GPIO16 and 17 used while PSRAM is on (`CONFIG_SPIRAM`, a WROVER module): High.
-   ESP32-S3 GPIO26 to 32 (the in-package or module flash and PSRAM on most modules) used: High unless the module datasheet frees them. ESP32-S3 GPIO33 to 37 used while octal PSRAM (`CONFIG_SPIRAM_MODE_OCT`) or octal flash is on: High.
-   ESP32-S3 GPIO19 and 20 (USB D- and D+) used for something else while the USB Serial/JTAG console (`CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG`) or TinyUSB is on: High; with neither on, Low with a note that it gives up USB.
-   ESP32 GPIO34 to 39 configured as an output or with an internal pull: High (they are input only, with no pulls).
-   A new ADC2 channel read in a build that uses Wi-Fi: High on ESP32, where ADC2 cannot be read while Wi-Fi is on. On other chips, check the datasheet and the ADC page of the pinned IDF; a read whose `ESP_ERR_TIMEOUT` or `ESP_ERR_INVALID_STATE` is not handled is High there.
-   The same GPIO assigned twice across the pin headers the diff touches: High.

## Partition table and Kconfig

-   Partitions in `partitions*.csv` that overlap, or an app partition smaller than the image (`idf.py size` shows it): Critical.
-   An offset, size or name changed for `nvs`, `otadata`, `phy_init` or an OTA app slot in a product that is already shipped: High, flagged for a person in the note: devices in the field keep their old table on an OTA update.
-   A new `Kconfig` option with no `default`, or one whose default differs from what the code assumed before: Medium.

## Release gates

When `.dev-factory/run.json` has `"release": true` (details in `docs/reference/release.md`):

-   Read the builder's record: `node "${CLAUDE_PLUGIN_ROOT}/bin/qa.mjs" release status --worktree <worktree> --head <sha>`. No passing record at this head: High (ship and auto-merge refuse it anyway, so say what is missing).
-   Run the lint yourself, `cd <worktree> && node "${CLAUDE_PLUGIN_ROOT}/scripts/release-lint.mjs" check --worktree <worktree> --base origin/<base>`, and report each High finding as High and each Medium one as Medium, with its Kconfig option and fix.
-   Read the excluded CVEs in the record (`sbom.excluded`, each with its reason) against the VEX file in the diff, if it changed: a statement that does not say why the code is not affected is Medium, flagged for a person.
-   A change to `CONFIG_BOOTLOADER_APP_SECURE_VERSION` (the record's `secureVersion`, or any `sdkconfig*` line in the diff): say in the summary that it burns an eFuse bit on every device that installs it and needs `release.secureVersionLabel` from a person; it is not a finding when `run.json` has `"secureVersionApproved": true`, and High when it has not.

## Recording

Record once with `qa.mjs review record --worktree <worktree> --axis firmware --head <sha> --summary "..." --findings '<json array>'`. The summary names the IDF version and chip you judged against, and any pin you checked against a datasheet rather than this list.
