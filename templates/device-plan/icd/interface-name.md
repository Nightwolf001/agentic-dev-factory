# Interface control document: FILL-IN interface name

Interface: IF-FILL-IN

FILL-IN what the link carries, between which boards, and who starts it.

## Signals

| Signal           | Board | GPIO | Direction | Notes   |
| ---------------- | ----- | ---- | --------- | ------- |
| FILL-IN-net-name | main  | 17   | out       | FILL-IN |

## Physical layer

FILL-IN baud rate, data bits, parity, stop bits, voltage level, flow control.

## Framing

FILL-IN how a frame starts and ends, the header fields with their sizes and byte order, the largest payload, and the CRC (polynomial, initial value, what it covers).

## Messages

| Type    | Name    | Direction | Payload |
| ------- | ------- | --------- | ------- |
| FILL-IN | FILL-IN | FILL-IN   | FILL-IN |

## Timing

FILL-IN acknowledgement timeout, retries, heartbeat interval and when the link counts as lost.

## Error handling

FILL-IN what each end does with a bad CRC, an unknown type, an over-long frame, a lost link and a restart of the other end.
