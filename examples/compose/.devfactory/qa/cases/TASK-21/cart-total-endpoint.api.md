# TASK-21, criterion 2: the cart endpoint returns the same total

## Request

`GET /api/cart` with the session of the account `local-admin`, on the task's own stack.

## Answer it must get

-   Status `200`.

## What must be true of the body

-   `total` is `"24.00"` and `currency` is `"EUR"`.
-   `lines` has two entries.
