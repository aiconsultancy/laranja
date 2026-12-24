# Offline release coordinator trial

The [Environment aggregate](environment.ts) uses Alchemy.Domain to record reservation, approval, execution and observation decisions. Each explicit `organisation/project/environment` scope has its own generation and command receipts. Only the in-memory host retains the event stream. Synthetic histories run in Domain’s in-memory host and a local SQLite-backed Durable Object.

From the repository root, using the Bun version in [`.bun-version`](../../.bun-version), run these commands.

```sh
bun install --frozen-lockfile --ignore-scripts
cd engineering/coordinator
bun install --frozen-lockfile --ignore-scripts
bun run check
```

The root install provides the shared compiler and formatter. The nested lockfile pins Alchemy.Domain and Alchemy `2.0.0-beta.88` with Effect `4.2.1`. The Apache-2.0 Alchemy.Domain package ships its own licence. The [local patch](patches/domain-beta-88.patch) lets optional Query success metadata explicitly hold `undefined` under strict declaration checking. The Node platform and React type packages satisfy Alchemy's declarations. The nested dev dependencies include Miniflare and Worker types. The restart tests launch workerd on loopback and remove the temporary store on exit. They need no Cloudflare account or deployed bindings.

See the [comparison table and recovery policy](../../docs/alchemy-domain.md#how-to-interpret-a-replay) for static, gateway and runner histories. The [builder rehearsal](../../docs/dependency-transition.md) uses committed Git blobs.

The [replay](environment.test.ts) checks independent approval, monotonically increasing generations, changed plans, revoked grants and stale observations. Competing requests leave one reservation. An accepted command retried with the same ID and input returns its original receipt, including after settlement. An accepted ID reused with different input is rejected within its environment. A receipt records what happened at that point in the event stream.

The [grant comparison](grants.test.ts) uses synthetic signed identities and the gateway’s own policy checks. Other tests inject grants, plan identities, compatibility and observation freshness as trusted fixtures. A live adapter would need to establish those facts, persist the event stream and receipts, and safely reconcile uncertain writes. The in-memory replay does not establish restart recovery or provider behaviour.

## Static restart rehearsal

Run `bun test binding.test.ts restart.test.ts` here after both frozen installs. The [harness](runtime.ts) builds the Worker, addresses an object by its full environment name, disposes the runtime and opens a new one against the same directory. It only restarts between completed calls. The [binding test](binding.test.ts) checks the original pointer and refuses a different seed. The [histories](restart.test.ts) compare settled decisions with the shared static service, including a lost observation and a stale callback.

The [object](worker.ts) uses the aggregate’s synchronous prediction and reply to commit one accepted command, receipt and resulting snapshot in a SQLite transaction. Request and rollback claim the same admission key. Each later phase has its own slot. A repeat with identical decoded facts returns the historical reply, even after settlement. Conflicting reuse returns 409. A refusal leaves the slot free for a corrected command. No receipt expires in this trial.

The snapshot and seed contain only plain data. Introduce explicit storage codecs before adding transformed fields. Time is fixed to match the prediction fixtures. Use a trusted clock before making time-based decisions. An ordered history for rebuilding projections is still to come.

This adapter lets us seed the pilot’s static snapshot directly. The pinned Domain Cloudflare host imports events, and the aggregate has no legacy seed event. Reassess the adapter when testing that host with the required providers and receipt retention. Keep the restart cases for either implementation.

The harness supplies the seed and already resolved facts, including grants, proof and observations. It has no public handler, credentials or provider dispatch. Keep these test messages private. Before serving clients, authenticate each caller and resolve current authority and evidence independently, including permission to retrieve prior receipts.
