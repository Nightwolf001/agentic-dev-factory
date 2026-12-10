# Screen link frames survive a round trip

Run the host tests of the screen link component and read their log.

## Expect

-   Every frame type encodes and decodes to the same bytes.
-   A frame with a wrong CRC is dropped and counted.
