# Phase 10 W5 — Schema & migrations

Owner scope: `packages/database/**` + this file. No `apps/**` code was
touched; wiring these models into endpoints is the next wave. All changes
are **additions only** — no existing column was dropped, renamed, or
retyped, so existing code keeps working against the new schema.

## Migrations (apply in order, after `20270101021000_phase9_rls`)

| Migration | Contents |
|---|---|
| `20270101022000_phase10_pgvector` | pgvector extension (fail-fast guard), `ChunkEmbedding` + 4 partial HNSW cosine indexes + dimension CHECK, `DocumentChunk.embeddingModel/embeddingDimension/documentVersion/contentTsv` (generated tsvector + GIN), Json→vector backfill, RLS on `ChunkEmbedding` |
| `20270101023000_phase10_github_installations_files` | `GithubInstallation` (globally unique `installationId`), `Repository.githubInstallationId`, `StoredFile`, enums `GithubAccountType/GithubInstallationStatus/StorageProvider/FileScanStatus`, RLS on both new tables |
| `20270101024000_phase10_passkeys_support_document_versions` | WebAuthn credential/challenge fields, `SupportTicket` admin fields + `SupportTicketMessage` (+RLS), `Document` versioning (`version/previousVersionId/contentHash/storedFileId`), enums `TicketMessageVisibility/TicketAuthorType` |

Every new tenant table carries `workspaceId` + index and gets the Phase 9
RLS pattern in the same migration that creates it: `ENABLE` + `FORCE` RLS,
one `tenant_isolation` policy
(`app_rls_bypass() OR "workspaceId" = app_workspace_id()`, same for
`WITH CHECK`), DML grant to `devpilot_app`.

## 1. pgvector design

**Chosen: separate `ChunkEmbedding` table, one row per
`(chunkId, embeddingModel)`, dimension-typed columns.**
Fields (literal): `id, workspaceId, chunkId, embeddingModel,
embeddingMethod, dimension, embedding256, embedding768, embedding1024,
embedding1536, createdAt, updatedAt`.
Unique: `(chunkId, embeddingModel)`. A CHECK constraint
(`ChunkEmbedding_dimension_column_check`) enforces exactly one dimension
column is non-null and matches `dimension`.

Why not the alternatives:

- `vector` without dimension + metadata: pgvector **cannot build an HNSW
  (or ivfflat) index on a dimensionless vector column** — exact scan only.
  Rejected.
- One fixed `vector(1536)` column on `DocumentChunk`: cannot serve BYOK
  workspaces whose embedding model is 768/1024-dim, and mixes vector
  spaces when the model changes. Rejected.
- One table per dimension: works, but multiplies models/queries for no
  gain over dimension columns in one table.
- 3072-dim (`text-embedding-3-large`) is **excluded on purpose**: HNSW on
  `vector` caps at 2000 dimensions. Adopting it later = new migration
  adding `embedding3072 halfvec(3072)` + its HNSW index + CHECK update.
  Same recipe for any future dimension (e.g. 384).

Supported dimensions: **256** (existing local-hash fallback), **768 /
1024** (common Ollama models), **1536** (OpenAI `text-embedding-3-small`).

**Extension absence behaviour (fail-fast, by design):** the migration
first checks `pg_available_extensions`; if `vector` is unavailable it
raises with an operator hint and the whole migration rolls back —
nothing half-applied, no silent drift (schema.prisma declares
`ChunkEmbedding`, so skipping would break later queries). Operator fix:
pgvector-enabled Postgres image / install the package / allowlist +
pre-create the extension on managed Postgres, then re-run
`prisma migrate deploy`. HNSW also requires pgvector **>= 0.5.0**; the
migration checks `extversion` and fails the same way if older.
Consequence: **every environment that runs migrations (CI, staging,
prod) must provide pgvector** — the CI pgvector job (W4) is a hard
prerequisite, not optional.

**Backfill (in the migration, data-preserving):** `DocumentChunk.embedding`
(Json) is kept untouched. Rows whose Json is an all-numeric array of
length 256/768/1024/1536 are inserted into `ChunkEmbedding` with honest
provenance labels (the Json column never recorded the exact model):
`local-hash-256` for local-hash 256, otherwise
`legacy-provider-<dim>` / `legacy-local-hash-<dim>`, with
`embeddingMethod` copied from `Document.embeddingMethod`.
`DocumentChunk.embeddingModel/embeddingDimension` are set for backfilled
rows. Rows with an unsupported dimension or malformed Json are **left in
place** (no loss) for the re-embedding job. The insert is idempotent
(deterministic `cemb_<md5>` id + `ON CONFLICT DO NOTHING`).
For a large corpus, run the same INSERTs in id-range batches from a
worker instead of one migration transaction; verification queries:

```sql
-- rows still only in Json (need re-embedding), by dimension
SELECT jsonb_array_length(embedding::jsonb) AS dim, count(*)
FROM "DocumentChunk" c
WHERE c.embedding IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "ChunkEmbedding" e WHERE e."chunkId" = c.id)
GROUP BY 1 ORDER BY 1;
-- backfilled rows by model
SELECT "embeddingModel", dimension, count(*) FROM "ChunkEmbedding" GROUP BY 1,2;
```

**Next-wave code contract (raw SQL — `Unsupported` fields are excluded
from the Prisma client):**

```sql
-- insert (example: 1536 provider model; pick the column by dimension)
INSERT INTO "ChunkEmbedding"
  (id,"workspaceId","chunkId","embeddingModel","embeddingMethod",dimension,
   "embedding1536","createdAt","updatedAt")
VALUES ($1,$2,$3,$4,'provider',1536,$5::vector(1536),now(),now())
ON CONFLICT ("chunkId","embeddingModel")
DO UPDATE SET "embedding1536"=EXCLUDED."embedding1536","updatedAt"=now();

-- tenant-scoped ANN search (membership check + 404 stay in the service;
-- bind the RLS tenant context as today; never search across models)
SELECT c.id, c."documentId", c."chunkIndex", c.content, c.metadata,
       1 - (e."embedding1536" <=> $1::vector(1536)) AS cosine
FROM "ChunkEmbedding" e
JOIN "DocumentChunk" c ON c.id = e."chunkId"
WHERE e."workspaceId" = $2 AND e."embeddingModel" = $3
ORDER BY e."embedding1536" <=> $1::vector(1536)
LIMIT $4;
```

Tenant-filtered ANN can under-return; on pgvector >= 0.8 set
`SET LOCAL hnsw.iterative_scan = 'relaxed_order'` and tune
`hnsw.ef_search` with `EXPLAIN ANALYZE` + measured recall. Hybrid search
can fuse this with `ts_rank_cd("contentTsv", ...)` via RRF (sketch in the
old draft); note `ts_rank_cd` is **not BM25**. Index params
`m=16, ef_construction=64` are starting points, not tuned values.

**Document versioning:** `Document.version` (default 1),
`Document.previousVersionId` (self-FK, `SetNull`), `Document.contentHash`
(SHA-256 hex), `Document.storedFileId` (unique FK to `StoredFile`).
Re-ingesting changed content creates a new `Document` row with
`version = previous + 1`; `DocumentChunk.documentVersion` mirrors it so
retrieval can filter to the current version without a join. The service
decides when the superseded row is soft-deleted; schema does not force it.

## 2. GitHub installation mapping

`GithubInstallation` fields (literal): `id, workspaceId, installationId
(BigInt, @unique), accountId (BigInt?), accountLogin, accountType
(USER|ORGANIZATION), permissions (Json), events (Json),
repositorySelection, status (ACTIVE|SUSPENDED|REMOVED), suspendedAt,
removedAt, linkedById, linkedAt, lastEventAt, createdAt, updatedAt`.
`Repository.githubInstallationId` (nullable FK, `SetNull`) links repos
imported through the App.

- The global unique on `installationId` makes linking one installation to
  two workspaces impossible at the DB level. It is the **last** line of
  defence: before inserting, the service must verify via the GitHub API
  (App credentials) that the linking user controls the installation —
  otherwise anyone could claim another tenant's installation id.
- Webhooks: resolve tenant by `installationId` on the RLS system lane,
  then bind that workspace context; update `lastEventAt`, and
  `status/suspendedAt/removedAt` on `installation` suspend/delete events.
  Keep REMOVED rows for audit; a re-install gets a new GitHub
  `installationId`.
- `installationId/accountId` are `BigInt` in the Prisma client —
  serialize explicitly (string) in API JSON.

## 3. Passkeys

`WebAuthnCredential` already had `credentialId @unique, publicKey,
counter, transports, deviceName, lastUsedAt`. Added (literal): `name,
aaguid, deviceType, backedUp, backupEligible, publicKeyAlgorithm` +
index `(userId, createdAt)`. Contract: `credentialId`/`publicKey` are
base64url strings; `transports` is a JSON array string
(`'["internal","hybrid"]'`); `deviceType` is `'singleDevice' |
'multiDevice'`; new code writes `name`, falls back to legacy
`deviceName` for display. On each assertion, update `counter` +
`lastUsedAt` (+ `backedUp`) and reject a non-increasing non-zero counter
(clone detection).

`WebAuthnChallenge` (existing table, now with `credentialId, usedAt` +
index `(userId, purpose)`) is the challenge store — no separate cache
needed: `purpose` is `'registration' | 'authentication'`, short TTL in
`expiresAt`, consume atomically
(`UPDATE ... SET "usedAt"=now() WHERE challenge=$1 AND purpose=$2 AND
"usedAt" IS NULL AND "expiresAt">now()`; 0 rows = replay/expired,
reject), periodic job deletes expired rows. `userId` is null for
discoverable-credential login; those rows are reachable only on the RLS
system lane (pre-auth), like other pre-auth lookups. The challenge value
is not a secret, so it is stored as-is (unlike auth tokens).

## 4. File metadata

`StoredFile` fields (literal): `id, workspaceId, storageKey (@unique),
bucket, provider (LOCAL|S3|R2|MINIO), originalName, mimeType, sizeBytes
(BigInt), checksumSha256, uploadedById, scanStatus
(PENDING|CLEAN|INFECTED|FAILED|SKIPPED), scannedAt, scanDetails,
purpose, metadata (Json), deletedAt, createdAt, updatedAt`.
CHECK: `sizeBytes >= 0`.

- `storageKey` must be server-generated (e.g.
  `workspaces/<workspaceId>/<cuid>-<name>`), never client-supplied.
- Quota usage per workspace:
  `SELECT COALESCE(SUM("sizeBytes"),0) FROM "StoredFile" WHERE
  "workspaceId"=$1 AND "deletedAt" IS NULL;` (index
  `(workspaceId, deletedAt)` supports it). Enforce quota in the service
  before accepting an upload; soft-deleted rows stop counting
  immediately, object deletion/GC is a worker concern.
- Download only when `scanStatus = CLEAN` (or `SKIPPED` by an explicit
  audited policy) — service-enforced, not schema-enforced.
- `sizeBytes` is `BigInt` in the Prisma client — serialize explicitly.

## 5. Support tickets

`SupportTicket` already had `status, priority, assigneeId, requesterId,
subject, body, resolvedAt`. Added (literal): `category, source
(default 'web'), tags (Json), firstResponseAt, lastReplyAt, slaDueAt,
closedAt` + admin-queue indexes `(status, createdAt)`,
`(assigneeId, status)` (platform admin reads run on the bypass lane).

New `SupportTicketMessage`: `id, workspaceId, ticketId, authorId,
authorType (USER|ADMIN|SYSTEM), visibility (PUBLIC|INTERNAL), body,
attachments (Json array of StoredFile ids), createdAt, updatedAt`.
**`INTERNAL` messages must never be returned to the requester** — RLS
scopes rows to the workspace only; the visibility filter is a mandatory
service-layer check on every read path (list, detail, notifications,
exports). On reply, the service updates `lastReplyAt` (and
`firstResponseAt` on the first ADMIN PUBLIC reply).

## Verification (this change)

- `prisma format` + `prisma validate` (local engines via
  `PRISMA_SCHEMA_ENGINE_BINARY` / `PRISMA_QUERY_ENGINE_LIBRARY`):
  **schema valid**, 80 models / 41 enums (was 76 / 35). `prisma generate`
  also succeeded (client only, node_modules).
- Migration SQL for the non-vector parts was cross-checked against
  `prisma migrate diff --from-schema-datamodel <old> --to-schema-datamodel
  <new> --script` output (names/constraints match Prisma conventions);
  RLS/HNSW/CHECK/backfill/generated-tsvector parts are hand-written.
  Note: `contentTsv` is a GENERATED column while the schema declares
  `Unsupported("tsvector")` — review any future `migrate dev` diff before
  applying so it does not try to "fix" the generated column, the CHECK
  constraints, or the HNSW/GIN indexes.
- **Applied end-to-end on a local WASM Postgres (PGlite) with the
  pglite-pgvector extension** (no Docker/psql/embedded Postgres with
  pgvector exists in this environment; nothing was applied to any real
  or production database): all 14 migrations applied in order; seeded
  legacy chunks (256 local-hash, 1536 provider, 384 unsupported,
  malformed Json, null) → exactly the 256 + 1536 rows backfilled with
  correct provenance, 384/malformed/null left untouched in Json;
  4 HNSW indexes present; cosine self-similarity = 1; `contentTsv`
  search hit; dimension CHECK rejects a mismatched column; same
  `installationId` in a second workspace rejected by the unique index;
  quota SUM = 3500 with a soft-deleted file excluded; RLS+FORCE+1 policy
  on all 4 new tables; as `devpilot_app`: no context → 0 rows, `w1`
  context → only w1 rows, cross-tenant INSERT rejected by RLS.
- Fail-fast verified: the pgvector migration on a Postgres **without**
  the extension raises `pgvector extension is not available...` and
  leaves no `ChunkEmbedding` table behind.
- **Limits:** PGlite is WASM Postgres and its pgvector package reports
  `extversion 1.0.0` (packaging version, not upstream pgvector). This
  proves SQL correctness/semantics, not performance or managed-Postgres
  behaviour. Still required before production: run
  `prisma migrate deploy` against a real pgvector-enabled Postgres (CI
  job, W4), confirm the extension version there, and measure ANN
  recall/latency under tenant filtering.
