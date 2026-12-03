# SVC-4, criterion 2: a new order queues a receipt

## What starts it

The `order.created` message the request of `create-order-returns-201` publishes.

## What it must have done afterwards

-   Within 30 seconds the receipts worker logs `receipt queued` with the order id.
-   The `receipts` table holds one row for the order, with `state` `queued`.

## Where to see it

The worker's own output (`docker compose logs receipts`, or the service's log on a remote environment) and a read-only query of the `receipts` table.
