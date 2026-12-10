---
status: proposed
date: 2026-12-10
deciders: the device owner
---

# COBS framing with a CRC-16 on the screen link

## Context and Problem Statement

The screen link (IF-LINK) carries short commands and whole screens over a UART through a hinge cable, where a byte can be lost or corrupted. The receiver must find the start of the next frame after any error and must never act on a corrupted frame (REQ-LNK-001, REQ-LNK-002).

## Decision Drivers

-   Resynchronise on the next frame after any error, without a timeout
-   Detect corruption before acting on a frame
-   Simple enough to test on the host

## Considered Options

-   COBS-encoded frames ending in 0x00, with a CRC-16/CCITT-FALSE
-   SLIP framing with a CRC-16
-   A length-prefixed frame with a start byte and a CRC-32

## Decision Outcome

Chosen option: "COBS-encoded frames ending in 0x00, with a CRC-16/CCITT-FALSE", because a 0x00 never appears inside a frame, so the receiver resynchronises at the next delimiter whatever was lost, and the overhead is at most one byte in 254.

### Consequences

-   Good, because the encoder and decoder are pure functions with a host test (REQ-LNK-001)
-   Bad, because a CRC-16 detects corruption but does not authenticate the sender: the threat model covers that (T-01)

## Pros and Cons of the Options

### SLIP framing with a CRC-16

-   Good, because it is just as simple
-   Bad, because escaping can double a frame's size, and a screen payload is mostly bytes that would need it

### A length-prefixed frame with a start byte and a CRC-32

-   Good, because the CRC is stronger
-   Bad, because a corrupted length makes the receiver skip good frames until a timeout
