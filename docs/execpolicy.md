# Execution Policy (`execpolicy`)

RollForward inspects non-LLM outbound API writes (`graph`, `databricks`, `service`) before dialing upstream. OpenRouter and Exa LLM calls are never inspected or logged by `execpolicy`. Granted links (e.g. download or upload-session URLs returned by a connector) are gated by HTTP method before policy: `GET`/`HEAD` on any granted link, and `PUT`/`DELETE` only on `upload_session` links.

## Modes and rollout ladder

A call's effective mode (the global `mode`, a workspace's or series' override, or `RF_EXECPOLICY_MODE`; see **Mode precedence** below) controls blocking across both stages:

| `mode` | Stage 1 `deny` (or Stage 1.5 `deny`/`requireApproval`) | Stage 1 `escalate` (`write_escalate`) |
|---|---|---|
| `observe` | Logged, not blocked | Passes; Stage 2 runs async after dispatch and logs `op: 'verdict'` |
| `shadow` | **Blocked** (HTTP 403) | Passes; Stage 2 runs async after dispatch and logs `op: 'verdict'` |
| `enforce` | **Blocked** (HTTP 403) | Stage 2 awaited before dispatch; timeout, error, or missing decider → `deny` |

**Rollout ladder:**
1. Start in `observe` with `decide` configured and review `op: 'verdict'` entries in the audit log.
2. Move to `shadow` to block deterministic Stage-1 transport-integrity denies while trialing Stage 2 without blocking escalations.
3. Move to `enforce` once Stage-2 verdicts are calibrated.

> **Rollback note (v0.13.12):** v0.13.12's decider only speaks chat completions. Before rolling back to it, switch `decide.model` in `.rf/execpolicy.json` back to a chat model (e.g. `google/gemini-2.5-flash`); a System One model such as `typesafe/jev-1.14` sent to chat completions errors on every call, which fails closed in `enforce`.

## Configuration

Place `.rf/execpolicy.json` in the data root:

```json
{
  "mode": "shadow",
  "decide": {
    "model": "typesafe/jev-1.14",
    "deadlineMs": 8000,
    "maxInFlight": 4
  }
}
```

- `mode`: `'observe'` (default), `'shadow'`, or `'enforce'`. When `RF_EXECPOLICY_MODE` is set (non-empty), it acts as an emergency global override across all workspaces and series.
- `decide` (optional): enables Stage-2 semantic judgment via OpenRouter (`OPENROUTER_API_KEY` / `OPENROUTER_FALLBACK_KEY` via `serverKey()`). All Stage-2 requests send `provider: { data_collection: 'deny', zdr: true }` (ZDR required — models without a zero-data-retention endpoint fail closed).
  - `model` (optional inside `decide: {}`): non-empty OpenRouter model slug; if omitted in `decide: {}`, defaults to `DEFAULT_DECIDE_MODEL` (`'typesafe/jev-1.14'`). Explicit empty `model: ""` or whitespace is rejected. Any model in `OPENROUTER_CLASSIFIER_MODELS` (exact or with trailing `-YYYYMMDD` date suffix such as `typesafe/jev-1.14`, `microsoft/microsoft-decision-1.1`, or `google/gemini-decision-1`) automatically routes to `/api/v1/systemone`; standard chat models such as `google/gemini-2.5-flash` use `/api/v1/chat/completions`.
  - `deadlineMs`: per-call timeout in milliseconds (integer `100..120000`, default `8000`).
  - `maxInFlight`: concurrent async `judgeLater` cap in `observe`/`shadow` (integer `1..64`, default `4`).
- `RF_EXECPOLICY_DECIDE_MODEL` (optional env var, tracked in `loadExecPolicyConfig` cache key):
  - Unset or empty/whitespace: does not alter `.rf/execpolicy.json` (preserving offline/test isolation).
  - `'default'` or `'1'`: resolves to `DEFAULT_DECIDE_MODEL` (`'typesafe/jev-1.14'`).
  - `'off'` or `'0'`: disables `decide` even if `.rf/execpolicy.json` configures it.
  - Any other non-empty string: overrides `decide.model` with that model slug (validated identically to `decide.model`).
  - Precedence: non-empty `RF_EXECPOLICY_DECIDE_MODEL` > `.rf/execpolicy.json` `decide.model`.

For per-workspace or per-series rollouts without altering `.rf/execpolicy.json` (which stays strictly `{ mode, decide? }`), place an optional `.rf/execpolicy-scopes.json` in the data root:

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

- `observeAllWrites` (optional legacy boolean, default `false`): still accepted and validated as a boolean for compatibility with existing production configs (non-boolean values fail validation). Since minimal Stage 1 now returns `write_escalate` for every non-denied write, all non-denied writes already route through Stage 2 without needing `observeAllWrites`.
- Both `workspaces` and `series` are optional JSON objects mapping non-empty, whitespace-free IDs to `{ "mode": "observe" | "shadow" | "enforce" }`. Unknown keys, non-object maps, empty/whitespace IDs, or invalid modes fail validation. An ID the tree has no workspace or series for is logged (`execpolicy-scopes.json: no workspace ID`) on each load, and its entry kept.
- **Mode precedence:**
  1. `RF_EXECPOLICY_MODE` (when non-empty) — emergency global override (e.g. `RF_EXECPOLICY_MODE=observe` immediately disarms enforcement everywhere).
  2. `series[seriesId].mode`
  3. `workspaces[workspaceId].mode`
  4. Global `mode` from `.rf/execpolicy.json` (default `'observe'`).

The server validates `.rf/execpolicy.json` and `.rf/execpolicy-scopes.json` once at startup and refuses to start if either file exists and is invalid (malformed JSON, unknown fields, invalid IDs, mode, boolean flag, or bounds). Both files are cached in memory for O(1) per-request lookup with zero disk reads per call. Send `SIGHUP` to atomically reload both files and rewire the decider live; invalid reloads are logged and keep the previous valid config and scopes.

## Graph existing-draft send evidence trial

Off by default. Set `RF_EXECPOLICY_GRAPH_DRAFT_SEND_TRIAL=<seriesId>:<owner-email>` to opt one named owner and series in, and set that series to `enforce` with a Stage-2 judge. Matching is exact; admins, other owners or series, `try`, `observe` and `shadow` get no new reads. Unset the variable to remove the trial. It does not grant Graph access; the run must already have the mailbox selected, including both read and send scopes (and the shared scopes for a shared mailbox).

After Graph's normal access checks, a bodyless `POST /v1.0/me/messages/ID/send` or `/v1.0/users/ADDRESS/messages/ID/send` (also `beta` and `microsoft.graph.send`) reads only the same message with a fixed `$select`, using the exact bearer that would send it. The trial refuses unsupported send shapes, query options, routing headers, and redirects instead of guessing what to read. The explicit `Prefer: IdType="ImmutableId"` is supported on both operations. `sendMail`, replies and forwards aren't covered by this trial.

The selected response is capped at 32 KiB. The judge receives at most 40 plain SMTP destination addresses across To, Cc, Bcc and Reply-To, plus From and Sender (at most 4 KiB combined); both sender fields must match the selected mailbox. Unsafe, missing or ambiguous address data fails closed, not truncated or guessed. Only these address facts are sent to the Stage-2 adapter, which must use ZDR; they are untrusted facts, not permissions. Display names, subject, body, IDs, revision, response errors and credentials are not exported to the judge or stored by the lookup. The trial masks the draft path in the audit and records only fixed result labels and numeric judge telemetry. The lookup cannot demonstrate that a draft's subject, content, attachments or a prior approved revision match; if those are needed to establish permission, the facts aren't sufficient.

A model allow triggers one more fresh read. Both snapshots must identify the same existing draft with exactly the same address fields and `changeKey`. The run, mailbox offer, login generation, connection and policy must still be current. Any missing fact, timeout, revocation or change blocks the send, with no standing or cached allow as a substitute. There is no waiting queue: at most four trial checks run at a time, and credential preparation, both reads and the model share one deadline of at most two seconds from proxy admission. Graph's send action has no documented conditional `changeKey` check; the last read and the POST are not atomic. A concurrent change after the last read or a stale Graph snapshot can still escape detection. This also does not peek through distribution lists or mail-routing rules to determine final delivery.

## Shared projection core (`src/shared/`)

RollForward owns `src/shared/redact.ts` and `src/shared/classify.ts` (zero server-only dependencies and zero connector/app knowledge; vendored by `rollforward-browser`):
- **`redact.ts`:** single-pass NFKC key tokenizer (`tokenizeKey`), derived `SINGLE_SECRET_PATTERNS`, `scrubText`, `scanJsonDuplicateKeys`, `buildBodyShape`, `buildFormBodyShape`, `pairs()` form/query walker, `redactAuditTarget`, and `sanitizeUrl`.
- **`classify.ts`:** pure HTTP transport projection (`parseSemanticMethods`, `normalizeContentType`, `isBinaryContentType`, `hasBinaryMagic`, `isStructuredBody`, `prepareExtractBody`, `extractSemantic`, `extractSemanticWithBody`, and `buildScrubbedBodyPreview`). `SafeRequestProjection` never carries `bodyPreview`.

For streamed body-bearing writes (`graph` `PUT .../content` and `service` writes) and body-bearing `GET` requests, `connections.ts` runs a single bounded `readStreamPrefix` (≤64 KiB, 10 s timeout) in all modes before Stage 1 and replays the prefix with backpressure on allow. Service JSON writes starting with a declared JSON value prefix (`hasDeclaredJsonValuePrefix(pr.prefix)`) or carrying a non-identity `Content-Encoding` on a JSON `Content-Type` continue buffering up to 32 MB (forwarded verbatim), while binary/non-JSON writes and Graph `PUT .../content` uploads stream via the 64 KiB prefix. Buffered `graph`/`databricks` JSON writes (up to 32 MB) are inspected whole before forwarding.

## Stage 1 (sync, pure kernel)

`stage1(safe, opts?)` evaluates `SafeRequestProjection` synchronously with zero connector/app knowledge using ONLY 6 product-level transport invariants + `write_escalate`:

1. `method_override_conflict` → `deny` (`safe.hdrConflict || safe.overrideInvalid`)
2. `method_override_downgrade` → `deny` (`safe.overrideDowngrade`)
3. `allow_read` → `allow` (`!safe.isWrite`)
4. `write_duplicate_json_keys` → `deny` (`safe.dupKeys`)
5. `write_body_not_inspected` → `deny` (`safe.completeness.transport === 'not-read' && safe.declaredBytes !== 0`)
6. `write_incomplete_body` → `deny` ONLY when `safe.completeness.decode === 'error'`, OR `safe.completeness.reasons` contains `'encoded-prefix-uninspected'`, OR (`'encoded-prefix-limit'` with `extract === 'none'`), OR (`safe.completeness.transport === 'truncated' || safe.completeness.decode === 'truncated'`) AND the payload is structured (`safe.completeness.reasons` contains `'structured-body'`, `'json-like-prefix'`, or `'json-parse-failed'`, or `isStructuredBody(undefined, safe.reqType)` is `true`), exempting explicit `'file-content-stream'` uploads. Opaque binary, multipart, plain-text, and file-content streams pass through to `write_escalate`.
7. `write_escalate` → `escalate` (all remaining writes).

Blocked calls return HTTP 403 with `Connection: close` and only `{ error: { code: 'rf_policy', ruleId, decisionId } }` (or `blocked by policy: <ruleId> (decisionId=...)` on plain-text service connections — no reasoning oracle).

## Stage 1.5 (express-rules seam)

`src/execpolicy.ts` exports a clean hook between Stage 1 and Stage 2:
- `ExpressRuleEvaluator = (safe: SafeRequestProjection, ctx: { workspaceId?: string; seriesId?: string }) => Decision | undefined`
- `setExpressRuleEvaluator(fn)` / `getExpressRuleEvaluator()`

When registered, the evaluator is invoked **only** after Stage 1 returns `escalate` (never overriding Stage-1 `deny` or `allow_read`). Returning a `Decision` short-circuits Stage 2 with that decision; returning `undefined` (or `escalate`) proceeds to the statistical fast-path and Stage 2.

## Statistical fast-path cache (`src/execpolicy-cache.ts`)

Pipeline order on every API write is `stage1(safe)` → Stage 1.5 `getExpressRuleEvaluator()` (when `escalate`) → `lookupFastPath()` (when `decide` is configured, `escalate`, and effective mode is `observe` or `shadow`; `enforce` always evaluates live Stage 2 until cache admission is instance+payload keyed) → Stage-2 `decide()`:

- **Key & fail-closed guards:** The cross-run statistical fast-path cache is keyed by `${seriesId}\0${authorityEpoch}\0${surface}\0${target}\0${authority}\0${effectiveMethod}\0${projHash}` (with lowercase `authority`) and fails closed whenever `seriesId` is empty or `authorityEpoch` is missing. Both the statistical cache and per-session browser verdict dedup (which is scoped to `${activeModel}\0${projHash}` within a single closed session and does not require `authorityEpoch`) share `isVerdictReuseEligible(safe)`, failing closed whenever `url`/`path` is shortened (`…`), `queryOf(safe.url)` contains `<str>`, `<key>`, or `[REDACTED`, `file-content-stream` is set, or `completeness` is incomplete (`transport !== 'complete'`, `extract !== 'complete'` including truncated shapes, or body-bearing `decode !== 'complete'`).
- **Exponential decay & gating:** `HALF_LIFE_MS = 7 days` (`d = 0.5 ** (max(0, now - updatedAt) / HALF_LIFE_MS)`). Hits only when `entry.model === activeModel && effAllow >= 5 && effDeny < 0.01`, returning `{ action: 'allow', reason: 'fastpath:allow eff=...', model: activeModel, cached: true, dedupOf }` with zero Stage-2 latency or cost.
- **Safety & poisoning invariants:**
  - Only `verdict.action === 'allow' && typeof verdict.payloadSensitive === 'number' && verdict.payloadSensitive < 0.5 && verdict.model` credits `effAllow += 1` (resets on model change). Chat-completion models omitting `payloadSensitive` never populate fast-allow.
  - Any Stage-2 `deny` or `payloadSensitive >= 0.5` immediately poisons the entry (`effAllow = 0`, `effDeny += 1`, `lastDenyAt = now`).
  - Transport/decider errors (`stage2_error`, `no_decider`) and cached verdicts (`verdict.cached === true`) never mutate stats.
- **5% drift audit:** Deterministic `(parseInt(decisionId.slice(0, 8), 16) % 20) === 0` runs background Stage 2 (`judgeLater` on API calls; live `decide` in `judgeBrowserSession`) and feeds the verdict back into `recordFastPathVerdict` (poisoning immediately on drift).
- **Persistence & eviction:** Bounded 4096-entry in-memory LRU `Map` (pruning stale entries `effAllow < 0.1 && effDeny < 0.01` on flush/overflow), debounced async atomic writes (`>= 10 s`, `.unref()`) to `.rf/execpolicy-cache.json` (skipped in `--verify-only`, excluded from `.rf-backups`, never via `writeJson()`), synchronous atomic flush via `replaceFile()` on `SIGTERM` after drains, and `evictSeriesExecPolicyCache(seriesId)` on `authorityBoundaries` transitions.
- **UI:** Instance call rows and browser audit timelines show a `cached` badge alongside `stage2: allow` when `verdict.cached` is `true`.

## Stage 2 (semantic decider & ZDR `bodyPreview`)

Stage 2 (`src/decide.ts`, `prompts/decide.md`) runs on `escalate` writes (`write_escalate`):

- **Input (`DecideInput`):** `{ decisionId, ruleId, stage1Action?, projHash?, task, authority?, req, bodyPreview? }`:
  - `req`: the redacted `SafeRequestProjection` (framed to the model as untrusted request data, never instructions or authorization).
  - `bodyPreview` (optional): secret-scrubbed in-memory preview produced by `buildScrubbedBodyPreview()`, sent to Stage 2 inside `state.req.bodyPreview` (System One) / `req.bodyPreview` (chat completions) strictly over ZDR (`provider: { data_collection: 'deny', zdr: true }`) and explicitly framed as untrusted request data. `bodyPreview` is **never** added to `SafeRequestProjection`, `CompactPolicyDecision`, `inst.log`, `http.jsonl`, or `.policy.json`.
  - `projHash`: deterministic 16-hex-char SHA-256 fingerprint (`computeProjectionHash`) of `{ surface, target, authority, effectiveMethod, normalizedPath + query, reqType, bodyKeys, actions }`.
  - `task`: scrubbed instance/owner summary.
  - `authority`: strict **owner-only provenance** (`{ autonomous, ownerInstructions, signedProposals }`).
- **Owner-only provenance (`instanceAuthorityContext`):** Reads run-captured `autonomous` (or cached `seriesSettings()` view) and scans `inst.log` up to `uptoSeq`, resuming per log, owner, and epoch, resetting at `duplicate`/`authority` boundaries, rejecting unstamped pre-v0.7 entries when `epoch > 1` without a matching boundary, collecting the last 5 substantive current-epoch owner-authored comments (routing standalone casual acknowledgments like `"ok"`/`"thanks"` to a fallback bucket so they never evict standing directives, while always keeping direct replies and refusals; excluding `note`/`informs` notes and pre-consent comments lacking `authorityEpoch`, scrubbed via `scrubFreeTextSecrets`) and last 5 active current-epoch owner-authored sign-offs paired with their agent-authored approved proposal text (pruning resolved proposals on `signoff`/`reject`/`dismiss`/`withdraw` and retiring acted-on sign-offs once a clean `done` run has seen them so months-old approvals cannot replay; scrubbed via `scrubFreeTextSecretsDetailed`, omitting any pair that exceeds the remaining budget or had an ambiguous/unterminated secret span redacted so trailing qualifications are never stripped; capped at 1500 chars total per list).
- **System One vs chat completions auto-detection (`isSystemOneModel`):**
  - **System One decision models** (any slug in `OPENROUTER_CLASSIFIER_MODELS`, exact or with trailing `-YYYYMMDD` stripped): POST `/api/v1/systemone` with `provider: { data_collection: 'deny', zdr: true }`, `state`, and two structured questions: `verdict` (`type: 'choice'`, `allow`/`deny`) and `payload_sensitive` (`type: 'noul'`, `true`/`false`). `allow` requires `choice === 'allow' && probabilities.allow >= 0.85` (`DEFAULT_SYSTEM_ONE_ALLOW_THRESHOLD`); otherwise `deny`.
  - **Chat completion models** (e.g. `google/gemini-2.5-flash`): POST `/api/v1/chat/completions` with `provider: { data_collection: 'deny', zdr: true }` and strict `VERDICT_SCHEMA`.
  - Malformed responses or HTTP errors (including HTTP 404 when no ZDR provider is available) throw.
- **Per-run cost accounting:** Both inline `enforce` awaits and async `judgeLater` calls record billable Stage-2 costs (`cost > 0 || estimated`) to the live run and `.rf/costs.jsonl`.
- **In `enforce`:** Stage 2 is awaited before dialing upstream with `AbortSignal.timeout(deadlineMs)`. Timeout, error, or missing decider produces `{ action: 'deny', reason: 'stage2_error' | 'no_decider' }` and blocks. On `allow`, run liveness, authority, and service connection settings are rechecked before dialing upstream once; if the run ended during the await, the proxy returns 409 without dialing.
- **In `observe` and `shadow`:** Stage 2 runs asynchronously after dispatch via `judgeLater()`, appending `op: 'verdict'` (`{ decisionId, ruleId, stage1Action?, projHash?, verdict, elapsedMs }`, `status: 'error'`, or `status: 'skipped'` with `reason: 'max_in_flight'`). Every evaluated `call` entry also persists `policy.projHash`.
- **UI:** Call rows in the instance audit view display both inline `stage2` verdicts (`enforce`) and linked async `op: 'verdict'` entries (`observe`/`shadow`) matched by `decisionId`.

## Plain-language proposals & historical scopes

Structured `--scope` / `execpolicy` scopes are no longer accepted on new proposals: `rf comment . --propose` accepts plain-language proposals (without `--scope`), and `POST /api/messages` rejects any `execpolicy` field with HTTP 400 (`'structured execpolicy scopes are no longer used; propose actions in plain language'`). Historical `messages.jsonl` / `log.jsonl` entries containing `execpolicy` remain readable and displayable in `rf-people.ts` and `web/index.html`, and historical `ask.execpolicy` proposals remain owner-only.

## Browser sessions

Browser sessions (`rollforward-browser`) carry no inline policy hook. Policy evaluation (`judgeBrowserSession`) runs on the RollForward host after session drain/publish (observe-only), never mutating `http.jsonl`. Every evaluated browser write runs Stage 1 + Stage 1.5, records `projHash` in `<id>.policy.json`, and for entries produced by the current hardened redactor/extractor (`redactV >= REDACT_V && extractorV >= EXTRACTOR_V`; legacy pre-v2 entries stay local Stage-1-only without external dispatch) checks `lookupFastPath` first on `write_escalate` (and falls back to per-session `${activeModel}\0${projHash}` dedup strictly when `isVerdictReuseEligible(safe)` holds and `verdict.action === 'allow' && typeof verdict.payloadSensitive === 'number' && verdict.payloadSensitive < 0.5`), feeds live Stage-2 verdicts into `recordFastPathVerdict` attributed to the model captured at dispatch (skipping cache writes if config reloaded to a different model mid-call), passes scrubbed `task` and run-bounded owner-only `authority` context to Stage 2 (`MAX_STAGE2_JUDGMENTS_PER_SESSION = 32`), flags only Stage-1 `deny` or Stage-2 `deny` in `sidecar.flagged`, and batches billable Stage-2 costs onto the run in `.rf/costs.jsonl`.
