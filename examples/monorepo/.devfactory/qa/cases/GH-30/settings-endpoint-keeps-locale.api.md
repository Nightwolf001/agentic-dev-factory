# GH-30, criterion 2: the settings endpoint keeps the language

## Request

`PUT /api/settings` with the body `{"locale": "de"}`, then `GET /api/settings`.

## Answer it must get

-   Status `204` for the `PUT`, `200` for the `GET`.

## What must be true of the body

-   The `GET` answers `locale` `"de"`.
