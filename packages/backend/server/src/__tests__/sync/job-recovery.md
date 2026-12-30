# Split worker recovery check

Run these AVA cases on the disposable Linux test environment only. The gateway
suite **clears its database** before each test. Give the run exclusive use of
the test database, Redis instance and queue. Stop all competing consumers.
Use a fresh synthetic account and no external integrations.

Run from `packages/backend/server` with the usual test dependencies, database
migrations and the repository's TypeScript loader. The harness must supply
`DATABASE_URL` for `127.0.0.1:28731/affine` through the test environment.
Leave credentials out of the command line. The opt-in guard checks the
test role and loopback service addresses before the gateway setup and
again in each child.

```sh
NODE_ENV=test QA_DISPOSABLE=1 QA_SPLIT_JOB_RECOVERY=1 \
SERVER_FLAVOR=sync REDIS_SERVER_HOST=127.0.0.1 REDIS_SERVER_PORT=28732 \
yarn test src/__tests__/sync/gateway.spec.ts --match='split worker recovery*' --timeout=3m
```

These cases are absent from the default suite. Use the exact title filter above.
The other gateway cases exercise the combined application independently.

## Linked trigger restart

Use the separate resources profile for the three-step chain case. It requires the disposable PostgreSQL database `127.0.0.1:28731/resources` and Redis at `127.0.0.1:28737`. The extra flag selects only those exact addresses. Supply the connection through the test environment just as for the original profile.

```sh
NODE_ENV=test QA_DISPOSABLE=1 QA_SPLIT_JOB_RECOVERY=1 QA_RECORD_CHAIN_RECOVERY=1 \
SERVER_FLAVOR=sync REDIS_SERVER_HOST=127.0.0.1 REDIS_SERVER_PORT=28737 \
yarn test src/__tests__/sync/gateway.spec.ts --match='split worker recovery Y04*' --timeout=3m
```

The test disconnects all clients and stops the first worker immediately after the parent commits. The database must now contain one completed run and one waiting child. A fresh worker finishes both descendants. Each step must have one receipt and one event. The final step queues one notification.

## Interrupted transaction

1. Approve a one-time create and notification job. Replace its policy
   revision, then approve a second job under the current policy.
2. Disconnect every test client. Fork the real worker role with a temporary
   test configuration. The child compiles the worker providers, starts the
   native permission runtime and calls
   `ExtensionJobWorker.drain()` directly. It skips application initialization
   so unrelated cron tasks, mail and external deliveries stay stopped.
3. Before the first transaction commits, the child confirms a receipt exists
   inside that transaction. The parent terminates only this owned child and
   checks that no record, receipt or effect escaped the lost transaction.
4. Wait for the database lease to expire naturally, roughly 45 seconds. A new
   child recovers the same job. Two concurrent deliveries and one late replay
   exercise the same lease.
5. Check the persisted attempt history, one record, one event, one receipt,
   one audit entry and one queued notification effect. The revoked schedule
   must have no operation or effects.

## Lost acknowledgment after commit

The trigger test creates a matching record, disconnects all clients and
kills the first child after the worker transaction commits. A new child
receives the original lease again. The test requires exactly one receipt,
event, audit and queued effect, with no recursive admission.

The batch test interrupts a worker after its first chunk. Another process
replays the old token, obtains a fresh lease, completes the next group and
stops. The owner reconnects and cancels the rest. The test checks the
persisted row counts, remaining work and unique committed receipts.

This exercises process loss and PostgreSQL recovery. Notification delivery
and automatic cron scheduling are separate checks. The test never opens
an extra worker HTTP listener or restarts an existing server.
