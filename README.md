# Contest AI — Document Extraction & Human Review

End-to-end PDF ingestion, LLM field extraction with verbatim evidence verification, human review (approve/correct), and versioned re-extraction with review carry-over.

Built as a Bun + Turborepo monorepo:

- **`apps/backend`** — Express 5 API + BullMQ worker (`worker.ts`) + OpenRouter LLM extractor (`src/agent/`)
- **`apps/web`** — Next.js 16 + React 19 review UI
- **`packages/db`** — Prisma 7 schema, migrations, and shared PostgreSQL client

---

## 1. How to Run It (and What to Click First)

### Prerequisites

- [Bun](https://bun.sh) (`1.3+`)wha
- Docker & Docker Compose
- An [OpenRouter](https://openrouter.ai) API key

### Setup

1. **Install dependencies:**

   ```bash
   bun install
   ```

2. **Start PostgreSQL 16 and Redis 7:**

   ```bash
   docker compose up -d --wait
   ```

   *(Default host ports: Postgres on `5434`, Redis on `6380` — override via `POSTGRES_PORT` / `REDIS_PORT` if needed.)*
3. **Configure environment variables:**
   - Ensure `packages/db/.env` has:

     ```env
     DATABASE_URL=postgresql://postgres:postgres@localhost:5434/contest_ai
     ```

   - Ensure `apps/backend/.env` has:

     ```env
     PORT=3001
     DATABASE_URL=postgresql://postgres:postgres@localhost:5434/contest_ai
     REDIS_URL=redis://localhost:6380
     OPENROUTER_API_KEY=sk-or-...
     OPENROUTER_MODEL=openai/gpt-4o-mini
     ```

4. **Run database migrations & generate Prisma client:**

   ```bash
   cd packages/db && bun run db:migrate && bun run db:generate
   ```

5. **Place fixtures & seed version 1 of each document:**
   - Put `documents.json`, `expected-fields.json`, and `documents/*.pdf` inside `fixtures/` at the repo root.
   - Seed v1 only (leaving `invoice-001.v2.pdf` unseeded for re-extraction testing):

     ```bash
     cd apps/backend && bun run seed
     ```

6. **Start the API, BullMQ Worker, and Frontend (3 terminals):**

   ```bash
   # Terminal 1 — API (http://localhost:3001)
   cd apps/backend && bun run dev

   # Terminal 2 — BullMQ Extraction Worker + Reconciler
   cd apps/backend && bun run worker

   # Terminal 3 — Review UI (http://localhost:3000)
   cd apps/web && bun run dev
   ```

### What to Click First

1. Open **`http://localhost:3000`** — watch the seeded v1 documents move from `queued` → `extracting` → `extracted` (or upload any PDF directly via the upload card at the top).
2. Click **`invoice-001`** (`Review →`) to open the review screen.
3. Click any field card to highlight its verbatim quote inside the Version 1 document text on the right; **Approve** several fields and **Correct** one (with an optional note).
4. Click **`+ Upload New Version`** in the top right and upload **`fixtures/documents/invoice-001.v2.pdf`**.
5. Once v2 finishes extracting:
   - Unchanged fields keep their reviews and appear as **`Carried Over`**.
   - Only the changed fields return to **`Needs Review` (`Pending`)**, sorted to the top with a **Previous Version (v1)** diff box showing the old value, old quote, and old review.
   - Use the **Versions (`v1` / `v2`)** chips in the header to verify v1's text, values, and reviews remain untouched and queryable.

---

## 2. Schema & Why

Defined in `packages/db/prisma/schema.prisma` (PostgreSQL):

```text
Document (1) ──▶ (N) DocumentVersion (1) ──▶ (1) Extraction   (audit log: model, prompt, rawResponse)
                         │
                         └──▶ (N) Value (1) ──▶ (N) Review    (append-only review actions & corrections)
```

- **`Document`**: Top-level identity (`id`, `title`, `type`, `createdAt`). Never overwritten when new PDFs arrive.
- **`DocumentVersion`**: Immutable snapshot per uploaded revision (`@@unique([documentId, versionNumber])`). Owns `filePath`, `parsedText`, `status` (`queued | extracting | extracted | failed`), `error`, and `rawLlmResponse`. Storing `parsedText` per version guarantees evidence verification and the review UI for v1 continue working identically even after v2+ exist.
- **`Extraction`**: Stores `model`, full `prompt`, and `rawResponse` per version for debugging and reproducibility.
- **`Value`**: One row per `(versionId, fieldKey)` enforced by **`@@unique([versionId, fieldKey])`** — guaranteeing idempotency so retries or duplicate runs can never create duplicate values. Tracks `value` (nullable for gaps), `evidence`, `gapReason`, `reviewState`, `carriedOver`, and `previousValueId` (pointing to the prior version's `Value` for diff rendering).
- **`Review`**: Append-only audit trail of human actions (`approve` | `correct`), `correctedValue`, optional `note`, and `carriedFromReviewId` (lineage back to the original review when carried over).

---

## 3. Extraction Coordination: Redis vs. Postgres & Failure Consistency

| Concern | Owner | Why |
| :--- | :--- | :--- |
| Document metadata, versions, `parsedText`, job status (`queued/extracting/extracted/failed`), extracted `Value`s, `Review`s, and LLM `Extraction` logs | **PostgreSQL** (System of Record) | Durable, relational, transactional, survives restarts and Redis flushes. |
| Transient extraction work dispatch & backoff retries | **Redis + BullMQ** (Disposable Queue) | Fast async decoupling (`POST /documents` returns `201` immediately without waiting for the LLM). Stores only `{ versionId }` with `jobId: versionId`. |

### How They Stay Consistent When One Fails

1. **DB-first upload**: `POST /documents` and `POST /documents/:id/versions` persist the PDF on disk and commit `DocumentVersion (status: "queued")` in Postgres *before* calling `enqueueExtraction(versionId)`. Enqueueing is wrapped in `try/catch` so a brief Redis outage never fails or drops an upload.
2. **Idempotent worker commits**: `extractDocumentVersion(versionId)` exits immediately if `status === "extracted"`, and commits `Extraction`, `Value`s (checking `(versionId, fieldKey)` uniqueness), carried-over `Review`s, and `status = "extracted"` inside a single Prisma transaction.
3. **Failure as a first-class state**: Any PDF parsing or LLM error sets `DocumentVersion.status = "failed"` with `error` stored in Postgres and is retryable via `POST /documents/:id/retry` (or the UI Retry button).
4. **Surviving `redis-cli FLUSHALL` + restart**: `apps/backend/src/agent/reconciler.ts` runs on worker startup (2s after boot) and every 20s. It scans Postgres for any `DocumentVersion` stuck in `queued` (>10s) or stale `extracting` (>2m) that lacks a `waiting`/`active`/`delayed` BullMQ job, resets stale `extracting` rows back to `queued`, and re-enqueues them. Running `FLUSHALL` mid-extraction loses zero data and leaves zero stuck documents.

---

## 4. Open Design Decisions

- **Correction model → Annotation on `Review` (`correctedValue` + `note`)**: Keeps `Value.value` immutable as the raw LLM extraction. Reviewers and auditors can always distinguish what the AI extracted from what the human corrected.
- **Verbatim evidence validation (Hallucination Defense)**: In `src/agent/evidence.ts`, `isEvidenceVerbatim()` checks exact substring match in `DocumentVersion.parsedText` first, then a whitespace/typographic-punctuation-normalized substring match (so PDF line wraps or smart quotes don't false-reject valid quotes, while any fabricated or altered wording is rejected). Invalid quotes are discarded and stored as a gap (`value: null` + explicit `gapReason`).
- **Carry-over "unchanged" definition**: `normalizeForComparison()` trims, collapses whitespace/newlines, and normalizes curly quotes/dashes before comparing `prev.evidence` vs `next.evidence` per `fieldKey`. This holds up even if surrounding paragraphs shift or re-wrap across pages, while reliably flagging any field whose quoted passage changed.
- **New version arriving while previous version is still extracting → Non-blocking queue + latest-wins**: `POST /documents/:id/versions` never rejects an incoming revision. It saves and enqueues `v(N+1)` immediately (returning `inFlightPreviousVersion` for visibility), preserves earlier versions untouched, and `extract.ts` always carries over from the latest prior `extracted` version (so if v3 arrives while v2 is still extracting, v3 still carries over v1's completed reviews).
- **UI live updates → Conditional 2-second polling**: Both `/` and `/documents/[id]` poll only while a visible document/version is `queued` or `extracting`, stopping once settled. Zero WebSocket state to manage and automatic recovery across server restarts.

---

## 5. What Was Cut for Time & What's Next

- **Cut for time:**
  - Authentication / multi-reviewer identity (`reviewerId` on `Review`)
  - PDF visual rendering with bounding-box overlays (we show and highlight quotes in `parsedText` instead)
  - Automated unit/integration test suite (Vitest) in CI
  - Per-document serialization lock (currently concurrent versions extract independently and carry over from the latest `extracted` version)
- **Next steps:**
  - Add Vitest suite covering verbatim quote rejection, carry-over diffs, idempotent double-runs, and `FLUSHALL` recovery
  - Add PDF.js viewer with page/coordinate highlighting alongside extracted fields
  - Add SSE (`GET /documents/:id/events`) to replace polling if sub-second UI latency is needed

---

## 6. What Changes at 10,000 Documents

- **File storage**: Move PDFs from local disk (`apps/backend/uploads/`) to object storage (**S3 / Cloudflare R2**) using presigned upload URLs (or streaming uploads) so API and worker replicas can scale horizontally without shared disk.
- **Database indexing & pagination**: Add cursor-based pagination and search/status filtering on `GET /documents`; add composite indexes on `(status, createdAt)` for fast reconciler sweeps and `(documentId, versionNumber DESC)` for version lookups.
- **Queue & LLM throughput**: Run multiple worker replicas with BullMQ rate limiting aligned to OpenRouter / provider RPM/TPM quotas, separate fast-retry vs. dead-letter queues, and add heartbeat timestamps (`lastHeartbeatAt`) on `DocumentVersion` for tighter stale-lock detection.
- **Large / scanned PDFs**: Add page-level chunking + OCR fallback (for scanned image PDFs) and structured JSON Schema enforcement per provider.
- **Observability**: Emit structured metrics (extraction latency, gap rate, hallucination rejection rate, LLM token cost per document) and store `Extraction` raw prompts/responses in cold object storage instead of Postgres rows once volume grows.

---

## API Reference

| Method & Path | Description |
| :--- | :--- |
| `POST /documents` | Upload a PDF (`multipart/form-data`: `file`, `type`, optional `title`). Saves file, creates v1 (`queued`), enqueues BullMQ job, responds immediately. |
| `POST /documents/:id/versions` | Upload a revised PDF (`multipart/form-data`: `file`) for an existing document. Creates `v(N+1)` and enqueues extraction + carry-over. |
| `GET /documents` | List all documents with current version, status, and review progress counts. |
| `GET /documents/:id` | Get document, all version summaries, and current version (or `?version=N`) with `parsedText`, `progress`, `values`, `reviews`, and `previousValue` diff info. |
| `GET /documents/:id/progress` | Get review counts (`total`, `pending`, `approved`, `corrected`, `carriedOver`, `gaps`) for current version (or `?version=N`). |
| `POST /values/:id/review` | Approve (`{ action: "approve", note? }`) or correct (`{ action: "correct", correctedValue, note? }`) an extracted value. |
| `POST /documents/:id/retry` | Reset a `failed` version to `queued` and re-enqueue it for extraction. |
| `POST /documents/:id/parse` | Manually trigger/verify PDF text parsing for debugging (`?version=N`). |
