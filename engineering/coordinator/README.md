# Offline release coordinator trial

The [Environment aggregate](environment.ts) uses Alchemy.Domain to record reservation, approval, execution and observation decisions. Each explicit `organisation/project/environment` scope has its own generation, events and command receipts. The trial runs on synthetic data in Domain's in-memory host.

From the repository root, using the Bun version in [`.bun-version`](../../.bun-version), run these commands.

```sh
bun install --frozen-lockfile --ignore-scripts
cd engineering/coordinator
bun install --frozen-lockfile --ignore-scripts
bun run check
```

The root install provides the shared compiler and formatter. The nested lockfile pins Alchemy.Domain and Alchemy `2.0.0-beta.88` with Effect `4.2.1`. The Apache-2.0 Alchemy.Domain package ships its own licence. The [local patch](patches/domain-beta-88.patch) lets optional Query success metadata explicitly hold `undefined` under strict declaration checking. The Node platform and React type packages satisfy Alchemy's declarations. The tests use the in-memory host without cloud bindings, local services or network access.

See the [comparison table and recovery policy](../../docs/alchemy-domain.md#how-to-interpret-a-replay) for static, gateway and runner histories. The [builder rehearsal](../../docs/dependency-transition.md) uses committed Git blobs.

The [replay](environment.test.ts) checks independent approval, monotonically increasing generations, changed plans, revoked grants and stale observations. Competing requests leave one reservation. An accepted command retried with the same ID and input returns its original receipt, including after settlement. An accepted ID reused with different input is rejected within its environment. A receipt records what happened at that point in the event stream.

The [grant comparison](grants.test.ts) uses synthetic signed identities and the gateway’s own policy checks. Other tests inject grants, plan identities, compatibility and observation freshness as trusted fixtures. A live adapter would need to establish those facts, persist the event stream and receipts, and safely reconcile uncertain writes. The replay does not verify provider behaviour or restart recovery.
