# Firmware variant

A repository with `platformio.ini`, an `sdkconfig` file or an ESP-IDF `main/CMakeLists.txt`.

Components are one folder per toolchain: each folder that holds `platformio.ini` or an ESP-IDF project, plus a host-side app folder (Node, Python) when there is one. Each gets an `AGENTS.md` with its build, flash and monitor commands.

The index must say who writes code where: which folders the factory may change, and which are written by hand. Hardware safety rules (pins, voltages, boot modes) go in the root or the hardware folder's file, never only in a feature doc.

Vendored components (`managed_components/`, `components/` from a registry, `lib/` from a package manager) are third-party: never add or edit an `AGENTS.md` there.
