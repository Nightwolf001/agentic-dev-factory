# Interface control document: screen link

Interface: IF-LINK

The screen link carries screens and backlight levels from the main board to the display board, and the display board's status back. The main board is the master: it sends, the display board answers. Both ends are reset independently, so either may start talking first.

## Signals

| Signal   | Board   | GPIO | Direction | Notes               |
| -------- | ------- | ---- | --------- | ------------------- |
| link_m2d | main    | 17   | out       | UART1 TX            |
| link_m2d | display | 16   | in        | UART2 RX, pulled up |
| link_d2m | display | 17   | out       | UART2 TX            |
| link_d2m | main    | 18   | in        | UART1 RX, pulled up |

Ground is shared through the hinge cable; there is no flow control.

## Physical layer

UART at 460800 baud, 8 data bits, no parity, 1 stop bit, 3.3 V logic, idle high. A 320x240 screen in the 4-bit palette format (38400 bytes) takes about 0.85 s, so a screen is sent as tiles (see Messages) and the display redraws only what changed.

## Framing

Each frame is COBS-encoded and ends with one 0x00 byte (ADR 0002). Decoded, it is:

| Field   | Size   | Notes                                                                             |
| ------- | ------ | --------------------------------------------------------------------------------- |
| type    | 1      | see Messages                                                                      |
| seq     | 1      | the sender's counter, wrapping at 255; an ACK or NACK echoes it                   |
| length  | 2      | payload length, little-endian, at most 1024                                       |
| payload | length |                                                                                   |
| crc     | 2      | CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) over type to payload, little-endian |

## Messages

Six frame types:

| Type | Name      | Direction       | Payload                                                               |
| ---- | --------- | --------------- | --------------------------------------------------------------------- |
| 0x01 | HELLO     | both            | protocol version (1 byte), firmware version (3 bytes)                 |
| 0x02 | ACK       | both            | none                                                                  |
| 0x03 | NACK      | both            | reason (1 byte): 1 bad CRC, 2 unknown type, 3 too long                |
| 0x10 | TILE      | main to display | x, y (2 bytes each), width, height (1 byte each), pixels              |
| 0x11 | BACKLIGHT | main to display | level 0 to 10 (1 byte)                                                |
| 0x20 | STATUS    | display to main | last seq drawn (1 byte), free heap in KiB (2 bytes), errors (2 bytes) |

## Timing

-   Every TILE and BACKLIGHT is answered with ACK or NACK within 50 ms; with no answer it is sent again, at most 3 times.
-   HELLO is sent by each end every 1 s while the link is idle, and once at start.
-   The link is lost when nothing valid has arrived for 3 s (REQ-LNK-002). The main board then power-cycles the display rail once (GPIO 13) and keeps sending HELLO.

## Error handling

-   A frame whose CRC does not match is dropped and counted; the receiver answers NACK reason 1 only when the header's type and seq decoded, so the sender retries at once instead of waiting for the timeout.
-   An unknown type is answered NACK reason 2 and dropped; a payload over 1024 bytes is answered NACK reason 3 and dropped.
-   Bytes are discarded up to the next 0x00 after any decode error, so one corrupted byte loses at most one frame.
-   A HELLO with a different protocol version stops the display board drawing and shows a fixed "update needed" screen it holds in flash.
-   After a restart of either end, the first HELLO resets the expected seq; the main board then sends the whole screen again.
