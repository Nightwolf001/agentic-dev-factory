# The server records the screen's acknowledgement

`POST /devices/dev-1/screen-acks` with `{"frame": 7}` against the server the host runs (`pnpm --filter server start:dev`).

It answers 201, and `GET /devices/dev-1/screen-acks?last=1` answers 200 with a body whose `frame` is 7.
