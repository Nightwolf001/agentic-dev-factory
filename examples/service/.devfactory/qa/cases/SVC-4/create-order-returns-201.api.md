# SVC-4, criterion 1: creating an order answers 201 with the new order

## Request

`POST /v1/orders` with the body `{"sku": "demo-1", "quantity": 2}` and the session of the account `staging-operator`.

## Answer it must get

-   Status `201`.
-   `Content-Type: application/json`.

## What must be true of the body

-   `id` is a non-empty string.
-   `status` is `"pending"`.
-   `quantity` is `2`.
