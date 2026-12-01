# Execution Policy (`execpolicy`)

RollForward inspects non-LLM outbound API writes (`graph`, `databricks`, `service`) before dialing upstream. OpenRouter and Exa LLM calls are never inspected or logged by `execpolicy`. Granted links (e.g. download or upload-session URLs returned by a connector) are gated by HTTP method before policy: `GET`/`HEAD` on any granted link, and `PUT`/`DELETE` only on `upload_session` links.

## Modes and rollout ladder

One `mode` controls blocking across both stages:

| `mode` | Stage 1 `deny` / `requireApproval` | Stage 1 `escalate` |
|---|---|---|
| `observe` | Logged, not blocked | Passes; Stage 2 runs async after dispatch and logs `op: 'verdict'` |
| `shadow` | **Blocked** (HTTP 403) | Passes; Stage 2 runs async after dispatch and logs `op: 'verdict'` |
| `enforce` | **Blocked** (HTTP 403) | Stage 2 awaited before dispatch; timeout, error, or missing decider → `deny` |

**Rollout ladder:**
1. Start in `observe` with `decide` configured and review `op: 'verdict'` entries in the audit log.
2. Move to `shadow` to block deterministic Stage-1 denies and unapproved writes while trialing Stage 2 without blocking escalations.
3. Move to `enforce` once Stage-2 verdicts are calibrated.

> **Upgrade note (v0.12.0):** Prior to v0.12.0, `shadow` behaved like `observe`. After upgrading, `shadow` blocks Stage-1 `deny` and `requireApproval`. Also, approval digests changed from keyed HMAC to plain canonical SHA-256, so undecided proposals and unused approvals from v0.11.x must be re-proposed.

## Configuration

Place `.rf/execpolicy.json` in the data root:

```json
{
  "mode": "shadow",
  "decide": {
    "model": "google/gemini-2.5-flash",
    "deadlineMs": 8000,
    "maxInFlight": 4
  }
}
```

- `mode`: `'observe'` (default), `'shadow'`, or `'enforce'`. When `RF_EXECPOLICY_MODE` is set (non-empty), it acts as an emergency global override across all workspaces and series.
- `decide` (optional): enables Stage-2 semantic judgment via OpenRouter (`OPENROUTER_API_KEY` / fallback key).
  - `model`: non-empty OpenRouter model slug.
  - `deadlineMs`: per-call timeout in milliseconds (integer `100..120000`, default `8000`).
  - `maxInFlight`: concurrent async `judgeLater` cap in `observe`/`shadow` (integer `1..64`, default `4`).

For per-workspace or per-series rollouts without altering `.rf/execpolicy.json` (which stays strictly `{ mode, decide? }` so rollbacks to v0.13.12 remain safe), place an optional `.rf/execpolicy-scopes.json` in the data root:

```json
{
  "workspaces": {
    "<workspaceId>": { "mode": "shadow" }
  },
  "series": {
    "<seriesId>": { "mode": "enforce" }
  }
}
```

- Both `workspaces` and `series` are optional JSON objects mapping non-empty, whitespace-free IDs to `{ "mode": "observe" | "shadow" | "enforce" }`. Unknown keys, non-object maps, empty/whitespace IDs, or invalid modes fail validation.
- **Mode precedence:**
  1. `RF_EXECPOLICY_MODE` (when non-empty) — emergency global override (e.g. `RF_EXECPOLICY_MODE=observe` immediately disarms enforcement everywhere).
  2. `series[seriesId].mode`
  3. `workspaces[workspaceId].mode`
  4. Global `mode` from `.rf/execpolicy.json` (default `'observe'`).

The server validates `.rf/execpolicy.json` and `.rf/execpolicy-scopes.json` once at startup and refuses to start if either file exists and is invalid (malformed JSON, unknown fields, invalid IDs, mode, or bounds). Both files are cached in memory for O(1) per-request lookup with zero disk reads per call. Send `SIGHUP` to atomically reload both files and rewire the decider live; invalid reloads are logged and keep the previous valid config and scopes.

## Shared projection core (`src/shared/`)

RollForward owns `src/shared/redact.ts` and `src/shared/classify.ts` (zero server-only dependencies; vendored verbatim by `rollforward-browser`):
- **`redact.ts`:** single-pass NFKC key tokenizer (`tokenizeKey`), derived `SINGLE_SECRET_PATTERNS`, `scrubText`, `scanJsonDuplicateKeys`, `buildBodyShape`, `pairs()` form/query walker, and `sanitizeUrl`.
- **`classify.ts`:** method-override parser, RFC 9110 strong `If-Match` parser, Spark SQL lexer/classifier, SharePoint / Graph / Databricks / E1 AIS classifiers, and plain canonical SHA-256 digests (`computeTargetDigest`, `computeSqlContextDigest`).

For streamed body-bearing writes (Graph `PUT .../content` and `service` writes), `connections.ts` runs a single bounded `readStreamPrefix` (≤64 KiB, 10 s timeout) in all modes before Stage 1 and replays the prefix with backpressure on allow; buffered Graph and Databricks JSON writes, as well as `service` JSON writes on structured E1 (`/jderest/`), SharePoint (`/_api/`, `/_vti_bin/`), and `/graphql` routes or starting with a JSON/whitespace prefix or `Content-Encoding` (including body-bearing `GET`, up to 32 MB, forwarded verbatim), are extracted whole even above 64 KiB.

## Stage 1 (sync, pure)

`stage1(safe, approval)` evaluates a `SafeRequestProjection` synchronously and calls `approval()` lazily only when a rule returns `requireApproval`:

- **Unconditional `deny`:**
  - Method-override conflicts, invalid verbs, or write→read downgrades (`method_override_conflict`, `method_override_downgrade`).
  - Databricks SQL `DROP`, `TRUNCATE`, `INSERT OVERWRITE` (including `FROM`-first), `REPLACE WHERE`, `MERGE ... THEN DELETE` (`databricks_destructive_ddl`), or uninspectable/ambiguous/unknown SQL (`databricks_sql_uninspectable`).
  - Opaque SharePoint `$batch`, CSOM `/_api/ProcessQuery` / `/_vti_bin/client.svc/ProcessQuery`, and non-REST `/_vti_bin/` writes (such as `*.asmx` SOAP batches) (`sharepoint_opaque_batch`), incomplete `DeleteByIds` selectors (`sharepoint_incomplete_selector`), and malformed, conflicting, or unattributed E1 AIS payloads (`e1_ais_ambiguous_or_malformed`).
  - Body-integrity failures on writes (including approved writes): duplicate JSON keys (`write_duplicate_json_keys`, detected on complete JSON bodies), unread body / prefix timeout (`write_body_not_inspected`), or truncated prefix (`write_incomplete_body`, except `graph:file_write` and non-JSON `allow_service_stream`; truncated JSON/JSON-like or whitespace-only prefixes independent of `Content-Type`, truncated `Content-Encoding` streams, and non-JSON writes over 64 KiB on SharePoint/E1/GraphQL routes fail closed), plus ambiguous/double-encoded write paths or opaque/unknown write payloads (`write_opaque_payload`).
- **`requireApproval`** (satisfied only by a matching owner-signed proposal; an approved write with a body-integrity failure is denied without consuming the approval):
  - Graph mail send / reply / replyAll / forward (`graph_send_mail`). Note: draft `POST .../messages/:id/send` keeps `recipientsComplete: false` so concurrent draft edits cannot bypass domain approval.
  - Graph file or mailbox delete, including `permanentDelete` (`graph_file_delete`).
  - Graph Excel `/workbook/` writes (`graph_excel_write`).
  - Databricks SQL DDL or `DELETE` (`databricks_ddl_or_delete`).
  - E1 AIS mutating writes (`e1_ais_write`).
  - SharePoint `DELETE`, `MERGE`, `PATCH`, `recycle()`, `DeleteByIds`, and destructive REST ops (`sharepoint_destructive_write`).
  - Generic HTTP `DELETE` across any surface (`http_delete`).
- **`escalate`** (routed to Stage 2):
  - Unguarded Graph `PUT .../content` (without a strong RFC 9110 `If-Match`, `If-None-Match: *`, or brand-new file) and unguarded SharePoint `PUT` (without a strong RFC 9110 `If-Match`) (`unguarded_overwrite_no_if_match`).
  - Safe wire verb escalated via method-override header (`method_override_escalation`).
  - Persisted/mixed GraphQL operations (`graphql_persisted_unknown`, `graphql_mixed_operation`).
  - Unknown Graph writes (anything outside `draft`, `mail_patch`, `mail_attachment`, `create_folder`, `upload_session`, governed `file_write`, and approval-gated ops → `graph_unknown_write`), unknown Databricks writes (anything outside `sql_*` → `databricks_unknown_write`), and opaque E1 AIS writes (`orchestrator`, `file`, or unrecognized `/jderest/` endpoints → `e1_ais_unknown_write`).
- **`allow`:** reads, Databricks SQL reads/cancels, guarded Graph file writes, drafts (including `createReply`, `createReplyAll`, and `createForward`), mail patches, inline `fileAttachment`/`itemAttachment` additions (never `referenceAttachment`), drive folder creation under `.../children` (strict `{name, folder}` whitelist with no `conflictBehavior=replace` in body or query), upload-session creation, and ordinary `service` writes (including ≤32 MB buffered JSON writes and >64 KiB streamed non-JSON `service:*` bodies via `allow_service_stream`, while still denying duplicate keys in complete JSON bodies, truncated JSON/JSON-like streams, prefix timeouts, ambiguous path encodings, `/jderest/` E1 paths, and `DELETE`).

Blocked calls return HTTP 403 with `Connection: close` and only `{ code: 'rf_policy', ruleId, decisionId }` (no reasoning oracle).

## Stage 2 (semantic decider)

Stage 2 (`src/decide.ts`, `prompts/decide.md`) runs only on Stage-1 `escalate`:

- **Input (`DecideInput`):** `{ decisionId, ruleId, task, req }` where `req` is the redacted `SafeRequestProjection` and `task` is a scrubbed summary of the instance and recent user comments.
- **Output (`Verdict`):** strict JSON-schema response `{ action: 'allow' | 'deny', reason: string }` via OpenRouter (`provider.data_collection: 'deny'`). Malformed responses or HTTP errors throw.
- **In `enforce`:** Stage 2 is awaited before dialing upstream with `AbortSignal.timeout(deadlineMs)`. Timeout, error, or missing decider produces `{ action: 'deny', reason: 'stage2_error' | 'no_decider' }` and blocks. On `allow`, run liveness and authority are rechecked before dialing upstream once; if the run ended during the await, the proxy returns 409 without dialing.
- **In `observe` and `shadow`:** Stage 2 runs asynchronously after dispatch via `judgeLater()`, appending `op: 'verdict'` (`{ decisionId, ruleId, verdict, elapsedMs }`, or `status: 'skipped'` with `reason: 'max_in_flight'` when the `maxInFlight` cap is reached, or `status: 'error'`).
- **UI:** Call rows in the instance audit view display both inline `stage2` verdicts (`enforce`) and linked async `op: 'verdict'` entries (`observe`/`shadow`) matched by `decisionId`.

## Scoped owner approvals

Agents propose scoped approvals with `rf comment . --propose --scope JSON` (or `POST /api/messages` with `execpolicy`). The server rejects agent-supplied digests, free-text displays, wildcards, broad prefixes, and raw secrets, and computes verbatim display fields plus plain canonical SHA-256 digests (`targetDigest`, `sqlContextDigest`, `upstreamBaseDigest`) server-side.

Canonical actions (7):
- `graph:sendMail` — explicit `domains` (1..16). **Mail approval binds recipient domains and use count only** (not subject, body, or attachments), as stated on the approval card.
- `graph:file_delete` — exact concrete Graph path (`target`).
- `graph:excel_write` — exact concrete `/workbook/...` path (`target`); never unlocks `DELETE`.
- `databricks:sql` — exact `sql` (non-destructive), optional canonical `parameters`, `warehouseId`, `catalog`, `schema`.
- `e1_ais_write` — concrete E1 form name (`target`), optional `host`/`port`/`site`/`connection`; service-qualified scopes (`connection` or `*.rf.internal` host) must resolve to a configured `service` connection and bind its canonical upstream base URL via `upstreamBaseDigest`; batch requests must mutate only the approved form.
- `sharepoint_destructive_write` — concrete `/_api/` or `/_vti_bin/` path + `host`, plus exact `ids` (1..64) for `DeleteByIds`.
- `http_delete` — exact concrete path + `connection` or `site`+`host`.

Approvals must be signed by the series owner in the current authority epoch and workspace. `maxUses` defaults to `1` (cap `20`), counted strictly from pre-flight `send` log entries carrying `approvalRef`. Stage 2 never touches approvals.

## Browser sessions

Browser sessions (`rollforward-browser`) carry no inline policy hook. Policy evaluation runs on the RollForward host after session drain/publish (observe-only), never mutating the browser HTTP log.
