# Centralized SHIP/SLAP advertisements

CARS owns SHIP and SLAP advertisement state for hosted project backends. A
dedicated `cars-advertisement-controller` deployment advertises every active
project capability under one network-specific node identity while retaining
each project's public backend URL in the advertisement.

Project backends are intentionally thin:

- `OverlayExpress.configureEngine(false)` omits `tm_ship`, `tm_slap`,
  `ls_ship`, and `ls_slap`.
- A passive advertiser can parse SHIP records for transaction propagation but
  cannot create, enumerate, or revoke advertisements.
- Project pods do not receive a `SERVER_PRIVATE_KEY`. The constructor key is
  process-local and ephemeral.

After a successful backend rollout, CARS verifies the running topic and lookup
service inventory and atomically replaces that project's desired capability
registry. The controller elects one writer with a MySQL advisory lock, creates
missing advertisements before revoking stale node-owned advertisements, and
records every operation in `cars_advertisement_operations`.

## Migration commands

The deployment image includes two deliberately separate migration tools:

```sh
npm run seed:advertisements
npm run revoke:legacy-advertisements
npm run revoke:legacy-advertisements -- --execute
```

The seed command discovers live backend services and excludes the four
node-owned discovery capabilities. Legacy revocation refuses to proceed unless
the node identity already covers the full active registry. Preview mode is the
default; `--execute` revokes old-key outputs and clears each retired key only
after its identity has no remaining advertisements.

Existing immutable backend images are migrated with the generated
thin `index.ts` from `generateCentralizedAdvertisementsIndexTs()` and
`CARS_CENTRALIZED_ADVERTISEMENTS=true`. The transformed entry point configures
the engine without SHIP/SLAP, installs the passive advertiser, and suppresses
advertisement sync. The existing CommonJS preload supplies a process-local
authentication key without persisting one in Kubernetes. Replacing the entry
point is deliberate: legacy projects run through `tsx`, whose application ESM
graph cannot be reliably monkey-patched from a synchronous Node preload.

## Runtime upgrade and recovery

The CARS API and advertisement controller use the published SDK 4 and
Toolbox 3 packages in the root lockfile. Generated project backends still
honor application pins. The default generated SDK and Overlay Express pins
stay on their previous compatibility line. Upgrade an application by
declaring a coherent dependency family and testing its generated image.

For a controller using ARC or Arcade, provision
`ADVERTISEMENT_ARC_CALLBACK_TOKEN` in the controller-only Secret before
installing the image. Use a dedicated random 32-byte value encoded as
unpadded base64url. Preserve it on restart. A private controller address
does not establish public callback reachability. Verify public propagation
separately. Keep health details restricted to the management network.

An explicitly upgraded project backend using a provider receives its own
`ARC_CALLBACK_TOKEN` via the immutable `cars-arc-callback` Secret in the
project namespace. Only the backend references this Secret. Helm owns
neither its value nor its lifecycle. CARS retains its digest in
`cars_project_arc_callbacks` across rollbacks. Back up these records and
the Secrets together. Restore a lost bound Secret from its original backup.
Newer backend overrides use HTTP readiness and drain for 30 seconds during
the 60-second termination grace period.

### Operator preparation for an existing controller

The previous CARS API has ten named migrations. The previous controller
has nine positional migrations. A normal upgrade of those journals makes
the old images unable to restart. Prepare the additional schema before
starting either preview. The controller bridge is specific to SHIP and
SLAP. Never run it against a hosted application's overlay database, which
may have its own factory migrations.

1. Rehearse with restored copies of all three stores. Back up the control
   and discovery SQL databases, discovery MongoDB and Secrets together.
   Check pending and failed rows plus any successful issuance missing
   from the current projection. Compare their transaction IDs against
   wallet storage and the actual inventory before permitting new writes.
2. Run `node dist/src/tools/prepare-runtime.js --check` with the controller
   database configuration. This checks the original journals, columns,
   uniqueness and index compatibility without applying changes. Resolve
   duplicate or inconsistent records in the original stores independently.
3. Drain writers, including project uploads and public overlay writes.
   Confirm every old API and advertisement worker is paused, its original
   advisory lock released, and a current coordinated backup available.
   With the same explicit advisory host and a valid UTC pause deadline,
   run `node dist/src/tools/prepare-runtime.js --apply` once. The tool
   obtains both writer leases and resumes interrupted additive changes.
   It widens the satoshi column, which can require a table rebuild.
   Keep the maintenance window open until the checks have completed.
4. Verify both original journals and the active inventory are unchanged.
   Start the paused API and controller previews. An unprepared schema
   stops startup before migration. The controller requires HTTP 200 and
   its maintenance state on the private `/health` endpoint. Its ordinary
   `/health/ready` endpoint omits this context. Only resume a single
   elected writer after inspecting the complete projection.
5. Roll back serving images only with old background writers fenced.
   The old writer lacks generation checks and cannot handle ambiguous
   paid actions. Restoring an old snapshot after writes would discard
   new ledger entries. Preserve all originals and roll forward with a
   compatible writer. Never remove migration journal entries.

The controller writes a pending row before each paid operation. A resolved
submission alone cannot authorize revocation. A new advertisement needs
the exact transaction and expected capability in discovery. A revocation
needs the old outpoint to disappear and the submitted transaction to be
applied to its topic. A fresh read resolves delayed projections. If the
wallet response was lost before an ID was persisted, reconcile the
original action in storage first. An administrator must verify the
outcome before correcting the pending row. A successful local projection
still requires independent public observation.

For the full integration suite, point `CARS_BILLING_TEST_PORT` and
`CARS_MONGO_TEST_PORT` at disposable loopback MySQL 8 and MongoDB 8
instances. Supply the disposable MySQL root password via
`CARS_BILLING_TEST_PASSWORD`. Run `npm ci` and `npm test` under both
supported Node versions. These tests create and remove isolated schemas.
Missing fixture ports skip the corresponding integrations.
