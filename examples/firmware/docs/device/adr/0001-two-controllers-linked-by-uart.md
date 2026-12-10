---
status: proposed
date: 2026-12-10
deciders: the device owner
---

# Two controllers linked by a UART

## Context and Problem Statement

The device needs Wi-Fi, two I2S audio paths and a 320x240 screen with smooth redraws (REQ-AUD-001, REQ-AUD-002, REQ-DSP-001, REQ-NET-001). One ESP32-S3 can drive all of them, but audio capture and screen redraws then compete for the same cores and DMA, and the screen sits in a lid on a separate board.

## Decision Drivers

-   Audio must not drop while the screen redraws (REQ-AUD-001)
-   The screen sits on its own board in the lid, joined to the base by a four-wire cable
-   Battery life of 10 hours (REQ-PWR-001)

## Considered Options

-   One ESP32-S3 driving the screen over a long SPI cable
-   An ESP32-S3 main board and an ESP32 display board joined by a UART
-   An ESP32-S3 main board and a display with its own controller over I2C

## Decision Outcome

Chosen option: "An ESP32-S3 main board and an ESP32 display board joined by a UART", because it keeps the audio and the screen on separate cores, needs only four wires through the hinge (power, ground, TX, RX), and lets the display board's rail be switched off at night.

### Consequences

-   Good, because each board's firmware is small and tested on its own, the link on the host (REQ-LNK-001)
-   Good, because the display rail can be switched off, which the power budget counts on
-   Bad, because there are two firmware images to sign and update, and a link protocol to keep compatible (icd/screen-link.md)

## Pros and Cons of the Options

### One ESP32-S3 driving the screen over a long SPI cable

-   Good, because one image and no protocol
-   Bad, because 40 MHz SPI through a hinge cable needs care, and redraws contend with audio DMA

### A display with its own controller over I2C

-   Good, because no second firmware
-   Bad, because 400 kHz I2C cannot redraw a 320x240 picture within 200 ms (REQ-DSP-001)
