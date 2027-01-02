# CARS Node — Cloud Automated Runtime System

**CARS Node** is the backend runtime system for deploying and managing BSV Blockchain-based Overlay Services at scale in a cloud environment. It orchestrates Kubernetes clusters, billing, domain setup, SSL issuance, and application lifecycle management for your projects. Together with the **CARS CLI** and the **LARS** (Local Automated Runtime System) toolkit, CARS Node provides a seamless path from local development to production cloud deployment.

If you’re familiar with the **[CARS CLI](https://github.com/bitcoin-sv/cars-cli)**, which developers use to build and deploy artifacts from their machines, then think of the **CARS Node** as its cloud counterpart—a dynamic environment that receives your deployments, provisions infrastructure, handles scaling, billing, and secure access to your running BSV Overlay Services.

**Deploy Me!** After you check out this README, head on over to [GETTING_STARTED.md](./GETTING_STARTED.md) to follow along for a complete, zero-to-hero deployment exercise!

## Opt-in BitGenius frontend publishing

The operator may reserve single-label hosts under `play.bitgenius.net` for
one authenticated publisher. Set `CARS_PLAY_PUBLISHER_SHA256` to the lowercase
SHA-256 of the lowercase compressed public identity key as ASCII. Enable
`CARS_PLAY_SHARED_TLS=true` only after the shared `bitgenius-play` Gateway,
`https-play` listener, certificate renewal and exact-route admission controls
are verified. Both domain assignment and deploy require that publisher. The
normal TXT, DNS, unique claim, project membership, funding and signed upload
checks still apply. The exact frontend domain is the opt-in. No CLI flag is
needed. Platform certificates and other projects keep their existing routing.

`CARS_PLAY_AUTHORITATIVE_DNS=true` opts only that publisher's Play frontend
assignments into direct proof checks. First verify that every API replica
can reach the owned authority at `64.6.44.5` over UDP and TCP port 53.
A single project TXT record and a single A record for `64.6.44.2` are
required. Aliases, IPv6 addresses, conflicting records and resolver errors
block assignment. Missing records get at most one fresh check. Leave the
switch unset or disable it to use the usual recursive verification. Other
domains always use the recursive path.

With `CARS_PLAY_STATIC_BUNDLES=true`, eligible frontend-only projects mount up
to 40 files and 256 KiB from a release-owned immutable ConfigMap with the same
pinned NGINX runtime, serving config, scaling and rollout policy. Other sizes
and unsupported copy semantics use the ordinary build. The API verifies the
deployed revision, runtime, mounts and bytes before reporting success. Disable
the bundle switch to return future releases to image builds with shared TLS.

The experimental `CARS_PLAY_ASSET_BRIDGE=true` option is off by default. Enable
only after all publishing controllers support it and the project can sustain
two successive zero-unavailable updates. It adds a second readiness interval
to eligible edits. It cannot speed up first publication. Each project accepts
one active upload while enabled. A competing request returns `CARS_PLAY_BUSY`
before consuming the signed URL.

For an eligible same-origin edit by the same publisher, the first upgrade
serves the existing document with both generations of versioned JS and CSS.
After verifying every Ready endpoint and two separate serving nodes, the
second upgrade serves the new document with the same assets. Only adjacent
generations are covered. The old paths can expire at the next edit. Changed
bytes under a reused asset URL, nonstandard layouts, static routing rules and
large release payloads use ordinary publication without this guarantee. Check
the deployment log for the selected mode. Verify Gateway convergence and
cross-generation reads during a private trial before enabling this option.

The two immutable ConfigMaps are part of each overlapping Helm revision.
History is capped at 20 revisions while enabled. An atomic rollback of the
second phase restores the previous page with both sets of assets. If a phase
fails, check current endpoints and claim, then retry with a fresh deployment.
Recovery excludes intermediate revisions. To retire the option, disable it
after active uploads complete. The next normal deployment removes the extra
mounts and ConfigMap and returns to the ordinary history cap.

Keep the namespace, ConfigMap, Helm release Secrets, database and runtime digest
in scope for backup and restore. Atomic Helm rollback restores prior bundle
data from release history. Verify the current custom-domain claim and matching
successful revision before any manual recovery. An address change keeps the
old play claim until a replacement rolls out. Payment recovery rejects stale
addresses. Delete through the existing project lifecycle to retire all project
objects. The wildcard key remains in the Gateway namespace.

## Table of Contents

1. [What is CARS Node?](#what-is-cars-node)
2. [Key Features and Responsibilities](#key-features-and-responsibilities)
3. [System Architecture](#system-architecture)
4. [Prerequisites](#prerequisites)
5. [Setup and Configuration](#setup-and-configuration)
   - [Step 1: Environment Variables & .env Setup](#step-1-environment-variables--env-setup)
   - [Step 2: Database and Kubernetes Cluster](#step-2-database-and-kubernetes-cluster)
   - [Step 3: Running CARS Node (Small Scale with Docker Compose)](#step-3-running-cars-node-small-scale-with-docker-compose)
   - [Step 4: Production Considerations](#step-4-production-considerations)
6. [How CARS Node Works](#how-cars-node-works)
   - [Projects and Deployments](#projects-and-deployments)
   - [Billing and Resource Tracking](#billing-and-resource-tracking)
   - [Domains and SSL Certificates](#domains-and-ssl-certificates)
   - [Logs and Debugging](#logs-and-debugging)
   - [Scaling and Load Balancing](#scaling-and-load-balancing)
7. [Integration with the CARS CLI](#integration-with-the-cars-cli)
8. [Admin and Developer Guides](#admin-and-developer-guides)
   - [Admin Tasks (Projects, Admins, Billing)](#admin-tasks-projects-admins-billing)
   - [Release Management and Artifact Deployments](#release-management-and-artifact-deployments)
   - [Adjusting Pricing and Billing Policies](#adjusting-pricing-and-billing-policies)
   - [Observability: Prometheus and Monitoring](#observability-prometheus-and-monitoring)
   - [Automation and CI/CD Integration](#automation-and-cicd-integration)
9. [Security Considerations](#security-considerations)
10. [Tips and Best Practices](#tips-and-best-practices)
11. [License](#license)

---

## What is CARS Node?

CARS Node is the “cloud runtime” counterpart to LARS (Local Automated Runtime System). While LARS helps you develop your BSV Overlay Services locally, CARS Node runs them in a Kubernetes-based cloud environment. It’s responsible for:

- Receiving deployment artifacts built with the CARS CLI.
- Provisioning Kubernetes resources (deployments, services, ingress) on-the-fly.
- Managing domain names, SSL certificates, and secure endpoints.
- Tracking resource usage and billing customers accordingly.
- Providing logs, visibility, and lifecycle management for your BSV Overlay Services.

In short, CARS Node takes your `deployment-info.json` and packaged artifacts and turns them into running, fully managed, and billed cloud services.

---

## Key Features and Responsibilities

- **Automated Kubernetes Provisioning:** CARS Node interacts with a Kubernetes cluster to schedule workloads, manage pods and services, and ensure high availability.
- **Shared Project Databases:** New backend deployments use operator-owned shared MySQL and MongoDB clusters by default, with per-project databases and users for isolation instead of per-project database pods and PVCs.
- **Dynamic Gateway routes and SSL:** Uses Envoy Gateway, Gateway API, `cert-manager`, and Let’s Encrypt to provision custom domains and HTTPS certificates.
- **Billing and Resource Usage Tracking:** Integrates with Prometheus to gather CPU, memory, disk, and network usage over time, billing projects automatically.
- **Multiple Environment Support:** Supports mainnet, testnet, and TerraTestNet project wallets. TTN deployments use Arcade for EF transaction broadcast and Arcade-backed go-chaintracks for proof/header validation, with no legacy ARC fallback.
- **Identity and Project Management:** Integrates with the standard BSV identity system, ensuring only authorized admins can create or manage projects.
- **Logging and Observability:** Centralized logs in MySQL, plus direct access to cluster-level frontend/backend logs via `kubectl` and API endpoints. In shared DB mode, MySQL and MongoDB logs are operator-managed rather than exposed to project tenants.
- **Health and Readiness Visibility:** Public system health endpoints plus project-aware health reports that inspect Kubernetes readiness, sticky routing, database topology, and backend HTTP health.
- **Extensible Setup:** Designed for both small-scale Docker Compose-based setups and large-scale, production-grade environments.

---

## System Architecture

At a high level, CARS Node is an Express.js server that:

- Connects to a MySQL database, normally `cars_db` on the shared operator MySQL cluster, to store project metadata, deployments, logs, and accounting records.
- Uses Kubernetes (k3s or a full upstream cluster) to run workloads.
- Integrates with `prometheus`-based monitoring for billing and metrics.
- Uses `helm` to manage deployments and `cert-manager` for SSL certificates.
- Stores artifacts locally before building Docker images and pushing them to a registry.
- Issues new releases by applying Helm charts dynamically constructed at runtime.
- Provisions per-project MySQL and MongoDB databases and credentials on shared operator-owned clusters before backend releases are installed.

---

## Prerequisites

- **BSV Project Structure:** Your deployed projects follow [a known structure (BRC-102)](https://github.com/bitcoin-sv/BRCs/blob/master/apps/0102.md) with `deployment-info.json`, a `backend/`, `frontend/`, and integrated sCrypt contracts (optional).
- **[CARS CLI](https://github.com/bitcoin-sv/cars-cli) Installed Locally (for developer workflows):** Use it on your dev machine to upload built artifacts.
- **OCI Registry:** Needed for project images. The development Compose file includes a loopback-only registry; production must use operator-managed storage and immutable digest references.
- **Kubernetes Cluster and kubectl Access:** CARS Node expects access to a k3s or Kubernetes cluster. Again, you can use the pre-configured Rancher k3s in the Compose file, or configure your own for larger scale. The Dockerfile bundled with the code installs `kubectl`, or you can run CARS directly on machine(s) that already have it.
- **Helm:** For deploying workloads as Helm releases. Again, present in the integrated `Dockerfile`, or you can install it yourself.
- **MySQL Database:** Persistent storage of CARS Node state. New production installs should put `cars_db` on the shared MySQL cluster and set `MYSQL_DATABASE_URL` accordingly. The integrated Compose file still provides a local MySQL service for development.
- **Shared Project Databases:** Production shared mode expects the Percona PXC operator, Longhorn storage class `longhorn-replicated`, and the shared database manifests in `k8s/shared-databases.yaml`.
- **SendGrid API Key:** For sending email notifications about billing, deployments, and admin changes. Provide it as an environmental variable or add it to a local `.env` for use with Compose.

---

## Setup and Configuration

### Step 1: Environment Variables & .env Setup

CARS Node is configured via a `.env` file. Run:
```bash
npm run setup
```
This interactive script asks for all required environment variables, including `CARS_NODE_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE_URL`, `CARS_PROJECT_DB_MODE`, `SHARED_MYSQL_ADMIN_URL`, `SHARED_MONGO_ADMIN_URL`, `MAINNET_PRIVATE_KEY`, `TESTNET_PRIVATE_KEY`, optional `TTN_PRIVATE_KEY`, `TAAL_API_KEY_MAIN`, `TAAL_API_KEY_TEST`, the TTN Arcade/ChainTracks endpoints, `K3S_TOKEN`, `DOCKER_REGISTRY`, `PROJECT_DEPLOYMENT_DNS_NAME`, `SENDGRID_API_KEY`, and more.

### TerraTestNet projects

Set `TTN_PRIVATE_KEY` to enable project creation with `network: "teratestnet"` (the alias `ttn` is accepted at the API boundary). The node uses `TTN_STORAGE_URL` for that wallet. Generated TTN overlays receive `NETWORK=ttn`, `TTN_ARCADE_URL` (defaulting to the public TTN Arcade endpoint), and a go-chaintracks provider using `TTN_CHAINTRACKS_URL` or the same Arcade host. TTN never receives `ARC_API_KEY`, because legacy ARC's BEEF contract is not compatible with Arcade's EF `/tx` contract.

The TTN funding key and its storage are isolated from the existing mainnet and testnet wallets. If `TTN_PRIVATE_KEY` is unset, existing networks continue to operate and TTN project creation returns a configuration error rather than silently falling back to mainnet.

These variables control your server base URL, database credentials, private keys for blockchain operations, Docker registry configurations, and more. An example `.env` is provided for reference.

### Step 2: Database and Kubernetes Cluster

- **CARS Metadata Database (MySQL):** Set `MYSQL_DATABASE_URL` to the CARS metadata database. For shared production installs, this should be `cars_db` on `shared-mysql-haproxy.cars-operator-system.svc.cluster.local`.
- **Kubernetes Cluster:** CARS Node needs a cluster. For local testing, you can run `rancher/k3s` inside Docker Compose. In production, you might connect to an existing cluster via a KUBECONFIG file.
- **Shared Project Databases:** For new production deployments, install the shared databases first:

```bash
kubectl apply -f k8s/shared-databases.yaml
```

Before applying, replace the `CHANGE_ME` values in that manifest with generated credentials. The default deployment creates:

- `shared-mysql`: a 3-pod Percona XtraDB Cluster with 2 HAProxy pods, 200Gi Longhorn-backed PXC volumes, and 7-day MySQL binary-log retention.
- `shared-mongo`: a MongoDB replica set with 2 data-bearing members, 1 arbiter, and 100Gi Longhorn-backed data-member volumes.

Then set:

```bash
CARS_PROJECT_DB_MODE=shared
SHARED_DB_NAMESPACE=cars-operator-system
SHARED_MYSQL_ADMIN_URL=mysql://root:<password>@shared-mysql-haproxy.cars-operator-system.svc.cluster.local:3306/mysql
SHARED_MYSQL_APP_HOST=shared-mysql-haproxy.cars-operator-system.svc.cluster.local
SHARED_MONGO_ADMIN_URL=mongodb://root:<password>@shared-mongo-0.shared-mongo.cars-operator-system.svc.cluster.local:27017,shared-mongo-1.shared-mongo.cars-operator-system.svc.cluster.local:27017/admin?replicaSet=rs0&authSource=admin
SHARED_MONGO_APP_HOSTS=shared-mongo-0.shared-mongo.cars-operator-system.svc.cluster.local:27017,shared-mongo-1.shared-mongo.cars-operator-system.svc.cluster.local:27017
SHARED_MONGO_ADDITIONAL_DATABASES=CARS_lookup_services
```

`SHARED_MONGO_ADDITIONAL_DATABASES` covers legacy overlay lookup-service databases that are not selected by the `MONGO_URL` path. It defaults to `CARS_lookup_services`; the migration CLI copies those databases without renaming them and grants the per-project Mongo user access so existing lookup services keep working after cutover.

Backend releases reuse both passwords from the existing project connection
Secret. MongoDB replica-set URLs are parsed by the MongoDB driver, without
connecting during credential parsing. Missing, malformed, unexpected-user or
unexpected-host credentials fail closed; they never trigger automatic password
rotation. For an interrupted release that changed a database login before its
Secret was installed, an operator must reconcile the database user to the
verified stored credential before resuming replacement workloads.

The insecure legacy per-project database mode has been retired. CARS accepts only
`CARS_PROJECT_DB_MODE=shared`, where each project receives unique credentials
and database-level isolation without namespace-local database administrators.

### Step 3: Running CARS Node (Small Scale with Docker Compose)

For local development only:

1. Ensure Docker and Docker Compose installed.
2. Run `docker-compose up` from the provided `docker-compose.yml`.  
   This sets up:
   - `cars-mysql` (MySQL database)
   - `cars-k3s` (K3s Kubernetes server)
   - `cars-registry` (local Docker registry)
   - an isolated Buildah controller for project images
   - a separate namespace-lifecycle controller
   - `cars-node` (The CARS Node itself)

Once running, CARS Node listens on `CARS_NODE_PORT` (default: 7777). The Compose
topology is not a production security boundary; it keeps its development ports
on loopback and retains a privileged local k3s container.

### Step 4: Production Considerations

For larger scale or production:

- **Kubernetes authorization:** Give the API service account only the documented platform-read and per-project runtime roles. Run namespace creation/deletion through the separate lifecycle identity and admission policy; never use a cluster-admin kubeconfig.
- **Build isolation:** Run the Buildah controller as a tokenless, Kubernetes-token-free sidecar. The API container runs non-root with no Linux capabilities. Deploy only the digest returned by the registry push.
- **Registry:** Restrict registry writes to the build path and consume immutable image digests.
- **Custom Domains & SSL:** Ensure that `PROJECT_DEPLOYMENT_DNS_NAME` is a domain you control. CARS Node uses Let’s Encrypt via `cert-manager`.
- **Prometheus & Observability:** Make sure your Prometheus endpoint is stable and reachable.
- **High Availability:** Use the shared Percona PXC and MongoDB clusters for project databases, keep CARS metadata in `cars_db` on shared MySQL, run multiple CARS Node instances behind a load balancer, and ensure persistent volumes for registry and shared database clusters.

---

## How CARS Node Works

### Projects and Deployments

- **Projects:** Each BSV Overlay Services deployment managed by CARS Node is a “project.” A project has admins, a unique UUID, a private key, and a balance.
- **Deployments (Releases):** Each time you run `cars release now` or create a release manually, you upload an artifact (tarball) to CARS Node. It extracts the artifact, builds Docker images (backend and/or frontend), and then deploys them to Kubernetes using Helm.

### Billing and Resource Tracking

CARS Node periodically queries Prometheus for CPU, memory, disk, and network usage of each project’s namespace. It calculates costs based on configured rates and debits the project’s balance. Ordinary uploads require a positive balance. Projects with service credits, fully discounted or zero rates, or billing disabled can publish without funding. Cash debits trigger email alerts when the balance crosses a threshold.

### Domains and SSL Certificates

CARS Node uses Kubernetes Gateway API with Envoy Gateway and `cert-manager`:

- Each project gets subdomains of `PROJECT_DEPLOYMENT_DNS_NAME` by default:  
  `frontend.<project-id>.<project-deployment-dns>`,  
  `backend.<project-id>.<project-deployment-dns>`.
- You can also set custom domains by adding TXT verification records. Once verified, CARS Node updates ingress and triggers SSL certificate issuance. Be sure to point any custom domains to the cluster's ingress IP for reachability.
- Let’s Encrypt SSL certificates are managed automatically.

Ordinary upgrades keep the current certificate reference and listener order
for every serving hostname, including legacy certificates shared by several
hosts. A separate first-time custom host may request its own certificate.
Shared Play certificates remain under the shared Gateway. A missing or
ambiguous binding, stale listener status, changed domain claim or revoked
publisher stops the release before Helm. The last deployed Helm revision
must match the live Gateway and routes. An old Ingress-only revision, a
repaired listener absent from the chart, or an extra release-owned route
requires reconciliation before automatic rollback is safe. Separate routes
owned by another release stay outside this check. Wait for any current deployment
to finish before changing a domain or starting another upload.

For a hostname migration, verify the owner, issuer, certificate names,
expiry and current Certificate Ready condition through the operator control
plane. Verify the new listener serves its hostname before removing the old
one. The project controller reads Gateway and HTTPRoute status. It cannot
verify certificate expiry from those signals.

### Logs and Debugging

- **Project Logs:** Stored in MySQL’s `logs` table. View them via API or CARS CLI.
- **Release (Deployment) Logs:** Logs related to a specific deployment stored similarly.
- **Resource-Level Logs:** Direct from `kubectl logs`. CARS Node provides endpoints to fetch logs for `frontend`, `backend`, `mongo`, `mysql` pods.  
- **Global Info and Metrics:** Query `cars global-info` to see public keys and pricing.

### Scaling and Load Balancing

By default, CARS Node runs a single replica of backend/frontend services. For greater scale, you can customize Helm templates to increase replicas. In production, you’ll run CARS Node in a stable environment, possibly with Horizontal Pod Autoscalers and more complex ingress rules.

---

## Integration with the CARS CLI

The CARS CLI is the frontend to CARS Node. Developers run `cars` locally to:

- **Build Artifacts:** `cars build`
- **Create Releases:** `cars release get-upload-url`
- **Upload Artifacts:** `cars release upload-files`
- **Configure Domains and Admins:** `cars project domain:frontend`, `cars project add-admin`

The CLI talks to CARS Node’s APIs. Everything you can do interactively (`cars` with no args) you can also do non-interactively with subcommands.

---

## Admin and Developer Guides

**[Deploy your CARS node now!](./GETTING_STARTED.md)**

### Admin Tasks (Projects, Admins, Billing)

- **Create a Project:** The CLI or direct API calls can create a project. Projects start with one admin.
- **Add/Remove Admins:** Add project admins by identity key or email. Project admins can inspect billing, top up active plans, and manage deployments and domains. The node operator controls prices and service credits.
- **Top Up Balance:** Use `cars project topup` or the API to add funds in satoshis.

### Release Management and Artifact Deployments

- **Upload Artifacts:** Once you run `cars build`, you get a `.tgz` artifact. `cars release now` or `cars release upload-files` sends this artifact to CARS Node.
- **Deploying to Kubernetes:** CARS Node handles the Kubernetes deployments automatically, running `helm upgrade --install` behind the scenes. In shared DB mode, backend project charts contain only app workloads, services, ingress, autoscaling, disruption budget, and app secrets; per-project PXC, HAProxy, MongoDB, arbiter, and database PVC resources are not rendered.

### Adjusting Pricing and Billing Policies

Run `node dist/src/tools/billing-admin.js < commands.json` from a trusted
node operator shell connected to the node database. The tool uses the same
`MYSQL_DATABASE_URL` as CARS. Restrict shell and database access to node
operators. There is no tenant route for changing billing policies.

Use one JSON object or an atomic array of up to 500. Each write needs a
printable actor and reason and a unique requestId of 8–128 letters, digits,
dots, colons, underscores or hyphens. Replaying the same command returns the
original result. Reusing an ID for a different command aborts the batch.
Use `inspect` to see current state. Keep audit reasons free of secrets.

```json
[
  {"action":"inspect"},
  {"action":"defaults","rates":{"cpu":1000,"mem":500,"disk":10,"net":200},"actor":"operator","reason":"Base tariff","requestId":"example-01"},
  {"action":"policy","projectId":"0123456789abcdef0123456789abcdef","discountBps":2500,"rates":{"mem":400},"actor":"operator","reason":"Partner rate","requestId":"example-02"},
  {"action":"credit","projectId":"0123456789abcdef0123456789abcdef","amountSats":500,"actor":"operator","reason":"Service adjustment","requestId":"example-03"},
  {"action":"policy","projectId":"0123456789abcdef0123456789abcdef","disabled":true,"actor":"operator","reason":"Covered by subscription","requestId":"example-04"},
  {"action":"inspect","projectId":"0123456789abcdef0123456789abcdef"}
]
```

- Prices are integer satoshis per CPU core or GiB for each five-minute
  window, from zero to one billion. Project overrides take precedence over
  node overrides, then environment defaults. Omitted keys remain unchanged.
  Set a key to `null` to inherit it again. The public pricing endpoint shows
  current node prices. Full authenticated project info includes effective rates.
- `discountBps` ranges from 0 to 10000. Each resource rounds up as before.
  The discount applies to the sum and fractional discounts carry forward.
  Positive service credits cover the remainder before any cash debit.
  They never enter wallet funds or change historical debits. The credit
  record carries a zero cash amount and `metadata.kind = service_credit`.
- `disabled: true` freezes service charges, credit consumption, new top-ups,
  and automatic project key funding. Already submitted transfers still settle.
  Usage with a positive measurement appears as a zero debit. Inspect
  `metadata.usage`, `grossSats`, `discountSats`, `serviceCreditUsedSats`
  and `billedSats` for reconciliation. Set `disabled: false` to resume
  prospectively. Existing balances and prior billing history are preserved.
- To constrain a policy or credit command, supply `requireAdmin` with the
  exact registered identity key. A missing administrator aborts the batch.
  To authorize **new** subscription projects only, use `action: "sponsor"`
  with `identityKey`, `enabled: true` and the same write attribution fields.
  Only a trusted platform service should hold this identity. It must verify
  entitlement before explicitly sending `billingProfile: "bitgenius-create"`
  to project creation. Ordinary requests keep normal billing. Confirm
  `billingDisabled: true` on creation and `billing.disabled` on project info.
  Publishers can skip automatic top-ups when `billing.fundingExempt` is true.
  Revoking with `enabled: false` stops new grants and preserves existing ones.

Roll out the additive migration and all metering replicas before enabling
policies. The audit history in `billing_actions` survives project deletion.
Older builds ignore these controls, so pause metering and sponsored creation
before an application rollback. Preserve the tables for recovery. To exercise
the integration test, set `CARS_BILLING_TEST_PORT` to a disposable local MySQL
server's loopback port and optionally set `CARS_BILLING_TEST_PASSWORD` for its
test root account. Run `npm test`. The suite creates and removes its own schema.

### Observability: Prometheus and Monitoring

- **Prometheus Setup:** CARS Node expects a working Prometheus endpoint.  
- **Logs and Metrics:** You can add additional dashboards or integrate with Grafana for advanced observability.
- **Health Endpoints:** CARS Node exposes `GET /health/live`, `GET /health/ready`, and `GET /health` for system health. Project admins can use the following two views.

`POST /api/v1/project/:projectId/info` reports the observed deployment,
ready replicas and routing. `POST /api/v1/project/:projectId/health` also
probes the live and ready HTTP endpoints of a configured backend.
Use the latter to verify end-to-end backend availability. Both views check
MySQL and MongoDB for backend and combined projects. A verified standalone
frontend omits all three backend checks.

The release ID comes from the project's image tag or the published Play
document. A maintenance image without a release tag can report a null ID.
New releases declare their targets on the Deployment. Existing workloads
are recognized from the generated containers, Service and routes. Missing
required components, inconsistent revisions or stale Ready replicas keep
the project offline.

### Shared DB Migration

Use the migration CLI to inventory and collapse existing per-project database workloads into the shared clusters:

```bash
npm run migrate:shared-db -- --all --dry-run
npm run migrate:shared-db -- --namespace cars-project-<project_uuid> --apply
```

The apply flow scales the app down, provisions the target MySQL and MongoDB users/databases, runs dump/restore jobs, also copies any `SHARED_MONGO_ADDITIONAL_DATABASES` such as `CARS_lookup_services`, patches the project DB secret, restores the app deployment, labels old DB resources with `cars.bsv.io/shared-db-migrated=true`, scales old DB StatefulSets to zero, and excludes old DB resources from Velero backups. It does not delete old PVCs or DB resources. Use explicit prune only after backup, retention, and verification:

```bash
npm run migrate:shared-db -- --namespace cars-project-<project_uuid> --prune
```

For CARS Node metadata, migrate `cars_db` into shared MySQL before restarting CARS Node with the shared `MYSQL_DATABASE_URL`:

```bash
npm run migrate:shared-db -- --cars-metadata --source-url "$MYSQL_DATABASE_URL" --target-url "mysql://cars_user:<password>@shared-mysql-haproxy.cars-operator-system.svc.cluster.local:3306/cars_db" --apply
```

### Automation and CI/CD Integration

Integrate `cars build` and `cars release now` into CI pipelines. After pushing code, CI can run these commands to automatically deploy new versions to CARS Node.

---

## Security Considerations

- **Private Keys:** Keep `MAINNET_PRIVATE_KEY`, `TESTNET_PRIVATE_KEY`, and optional `TTN_PRIVATE_KEY` secure. These keys are used for blockchain operations and must use network-isolated wallet storage.
- **Admin Access:** Only authenticated, registered identities can manage projects. Carefully control who can become a project admin.
- **HTTPS and Domain Verification:** Let’s Encrypt automation ensures end-to-end encryption for public endpoints.
- **RBAC separation:** CARS runtime, platform-read, and namespace-lifecycle permissions are separate contracts. Every project namespace receives one canonical RoleBinding and Pod Security labels; drift makes readiness fail. A newly provisioned namespace carries an explicit creation intent for at most120 seconds, measured from its immutable Kubernetes creation timestamp, while the SQL project transaction commits. The audit reports these as `creatingNamespaces`; missing security resources are allowed only during that bounded transition, and malformed present resources still fail. Once the SQL row exists, full namespace, RoleBinding and NetworkPolicy checks apply. Unmarked, expired, malformed and future-dated orphans fail readiness; retries and worker restarts cannot renew the deadline.
- **Artifact boundary:** Upload URLs expire and are single-use. CARS authenticates before reading the body, enforces compressed and expanded limits, rejects links and path traversal, and performs tenant builds outside the API container.
- **Durable authorization state:** Payment transactions, takedown actions, custom-domain claims, and deployment lifecycle status are stored transactionally so replicas cannot silently replay or diverge.
- **Continuous assurance:** Production builds run dependency audit, CodeQL, high/critical image scanning, and SBOM generation. Repository secret scanning, push protection, Dependabot alerts, automated security updates, and private vulnerability reporting are enabled.

---

## Tips and Best Practices

- **Start Small, Scale Later:** Begin with a local `docker-compose up` environment, then move to production clusters as you grow.
- **Regular Billing Checks:** Watch your project balances. Negative balances may lead to restricted ingress (in production scenarios). Emails are sent to project admins when balances get low.
- **Use Multiple CARS Configs:** In `deployment-info.json`, define multiple CARS configs for staging, production, or different cloud providers.
- **Continuous Deployment:** Combine `cars build` and `cars release now` in CI/CD to achieve fully automated deployment pipelines.

---

## License

CARS Node is licensed under the open BSV license. See [LICENSE.txt](./LICENSE.txt) for more details.

### Advertisement controller maintenance

The controller stops admitting loop work on SIGTERM/SIGINT, finishes its active
reconciliation or GASP operation, then releases leadership and closes HTTP/SQL
resources. Its five-minute idle wait is interruptible. Health context exposes
`maintenance.active`, `stopping`, `lastCompletedAt`, `nextRunAt`, and `nextGaspAt`
so operators can distinguish a follower or newly started process from a busy
controller without waiting for a six-hour GASP cycle. Preserve enough Pod
termination grace for active work; the controller does not force-cancel it.

Cached leadership is revalidated on the original SQL connection before each
iteration. A lost session clears leadership and returns an invalidated pool
resource for disposal. MySQL named locks remain server-local: both controllers
must share one lock authority during a database-writer transition. This change
does not turn named locks into a cross-server distributed lease.


### Database and API maintenance

Set `CARS_ADVISORY_MYSQL_HOST` identically on every API and advertisement
controller to keep cron, deletion, and advertisement locks on one explicit
MySQL server while ordinary data connections move between proxies. It inherits
the SQL credentials, database, port, and connection options. The authority must
stay healthy throughout the wave; changing it requires a separate quiescent
handoff and is not automatic database failover.

`CARS_BACKGROUND_PAUSED_UNTIL` accepts an ISO UTC deadline no more than four
hours ahead. It stops new cron, deletion-reconciler, and advertisement work;
accepted work finishes. A deletion requested during the pause retains durable
intent and returns HTTP 202 with `CARS_PROJECT_DELETE_PENDING`, not a claim of
completion. Expiry is reported in health context but keeps the fence closed:
an expired migration must never activate competing lock authorities. Operators
must restore a valid maintenance state or remove the pause after verified handoff.
During a lock-authority
migration, first drain the old workers and introduce paused replacements, prove
no old worker/lock remains, then unpause replicas on the common authority.

The API stops HTTP and timer admission on SIGTERM, awaits active requests,
cron/deletion work, and upload processing that continues after its HTTP 202,
then closes SQL pools. Kubernetes deployments must run the build controller as
a restartable init sidecar (`restartPolicy: Always`) so it remains available
until the API has finished, with enough Pod grace for admitted work. Maintenance
still checks for idle long builds/uploads before disruption; a one-hour grace
does not authorize interrupting a longer deployment. The build controller also
finishes accepted HTTP work on SIGTERM. Endpoint withdrawal and propagation
must precede process shutdown.

Shared Mongo readiness accepts either two Ready data replicas plus the legacy
arbiter or at least three Ready data replicas without an arbiter. Operators must
verify actual replication, majority writes, and membership transitions separately.

The API refreshes system health every ten seconds ahead of its unchanged
15-second cache expiry. A slow refresh does not extend that freshness bound,
and completed failed checks replace the cached result immediately. This reduces
probe latency during ordinary namespace audits without accepting stale health.

The maintained runtime image rebuilds the embedded Helm 4.2.4 and kubectl
1.34.11 tools with Go 1.26.12 and `golang.org/x/net` 0.64.0. Both build paths
pin the Linux amd64 archive SHA-256 from the [Go download manifest](https://go.dev/dl/?mode=json).
The runtime image must pass the HIGH/CRITICAL check before release.

### Mainnet header provider

`CARS_MAINNET_CHAINTRACKS_URL` selects an operator-qualified HTTPS Go Chaintracks
v2 endpoint for mainnet wallet header and Merkle-root checks. Without it, the
installed Wallet Toolbox default applies. The endpoint must not contain credentials,
a query or a fragment. Normal proof verification remains enabled. Testnet and Terra
Testnet keep their existing provider and broadcaster configuration. Qualify the
provider's network, current height and known block roots before activating it.


When the Evans build fleet is held, `build-production-source-patch.yml` is the
bounded hosted repair path for the source changes declared in
`.github/cars-source-patch-base.json`. It preserves every exact approved base
blob, verifies all unchanged compiled files and rebuilds only the declared
Helm/kubectl tools. The helper is limited to 64 KiB; the entire new layer is limited
to 256 MiB expanded and 96 MiB compressed. The complete image must pass the existing
high/critical vulnerability policy, dependency audit and SBOM checks. The workflow
exports hash-bound incremental registry content as an artifact; it does not deploy
or activate cluster builds. Network-ops owns registry promotion, exact cache
qualification and the fenced release. Retire this exceptional path after a
separately qualified full image supersedes it.
