# Execution Policy (`execpolicy`)

RollForward inspects non-LLM outbound API writes (`graph`, `databricks`, `service`) before dialing upstream. OpenRouter and Exa LLM calls are never inspected or logged by `execpolicy`. Granted links (e.g. download or upload-session URLs returned by a connector) are gated by HTTP method before policy: `GET`/`HEAD` on any granted link, and `PUT`/`DELETE` only on `upload_session` links.

## Modes and rollout ladder

A call's effective mode (the global `mode`, a workspace's or series' override, or `RF_EXECPOLICY_MODE`; see **Mode precedence** below) controls blocking across both stages:

| `mode` | Stage 1 `deny` | Stage 1 `escalate` (`write_escalate`) |
|---|---|---|
| `observe` | Logged, not blocked | Passes; Stage 2 runs async after dispatch and logs `op: 'verdict'` |
| `shadow` | **Blocked** (HTTP 403) | Passes; Stage 2 runs async after dispatch and logs `op: 'verdict'` |
| `enforce` | **Blocked** (HTTP 403) | Stage 2 awaited before dispatch; timeout, error, or missing decider → `deny` |

The worker can follow a [standing instruction](system.md#standing-instructions-and-repeat-approvals) without another vote. That does not put the worker's history or method into Stage 2. In `observe`, a reviewer who cannot verify that instruction can log a denial after the request went through. This is neither a veto nor proof of misconduct. An actual refusal still stands; the worker cannot bypass enforcement.

**Rollout ladder:**
1. Start in `observe` with `decide` configured and review `op: 'verdict'` entries in the audit log.
2. Move to `shadow` to block deterministic Stage-1 transport-integrity denies while trialing Stage 2 without blocking escalations.
3. Move to `enforce` once Stage-2 verdicts are calibrated.

> **Rollback note (v0.13.12):** v0.13.12's decider only speaks chat completions. Before rolling back to it, switch `decide.model` in `.rf/execpolicy.json` back to an available chat model (the old example `google/gemini-2.5-flash` has left Pi’s catalog and is still rejected for System One); a System One model such as `google/gemini-decision-2` sent to chat completions errors on every call, which fails closed in `enforce`.

## Configuration

Place `.rf/execpolicy.json` in the data root:

```json
{
  "mode": "shadow",
  "decide": {
    "model": "google/gemini-decision-2",
    "deadlineMs": 8000,
    "maxInFlight": 4
  }
}
```

- `mode`: `'observe'` (default), `'shadow'`, or `'enforce'`. When `RF_EXECPOLICY_MODE` is set (non-empty), it acts as an emergency global override across all workspaces and series.
- `decide` (optional): enables Stage-2 semantic judgment via OpenRouter (`OPENROUTER_API_KEY` / `OPENROUTER_FALLBACK_KEY` via `serverKey()`). All Stage-2 requests send `provider: { data_collection: 'deny', zdr: true }` (ZDR required — models without a zero-data-retention endpoint fail closed).
  - `model` (optional inside `decide: {}`): a System One classifier slug. If omitted, RF uses `DEFAULT_DECIDE_MODEL` (`google/gemini-decision-2`). Empty names, whitespace in a slug and known chat-only models are rejected. An unrecognized slug is still sent to `/api/v1/systemone`, not to chat completions; verify it with the provider before use.
  - `deadlineMs`: per-call timeout in milliseconds (integer `100..120000`, default `8000`; retrospective browser calls that attach screenshots enforce a 15 s floor).
  - `maxInFlight`: concurrent async `judgeLater` cap in `observe`/`shadow` (integer `1..64`, default `4`).
- `RF_EXECPOLICY_DECIDE_MODEL` (optional env var, tracked in `loadExecPolicyConfig` cache key):
  - Unset or empty/whitespace: does not alter `.rf/execpolicy.json` (preserving offline/test isolation).
  - `'default'` or `'1'`: resolves to `DEFAULT_DECIDE_MODEL` (`'google/gemini-decision-2'`).
  - `'off'` or `'0'`: disables `decide` even if `.rf/execpolicy.json` configures it.
  - Any other non-empty string: overrides `decide.model` with that model slug (validated identically to `decide.model`).
  - Precedence: non-empty `RF_EXECPOLICY_DECIDE_MODEL` > `.rf/execpolicy.json` `decide.model`.
- **Stage-2 judge prompt (`.rf/judge.md`, optional):** Stage 2 composes a two-layer principle-based prompt (`composeStage2Prompt` in `src/decide.ts`):
  1. **Mandatory core (`STAGE2_MANDATORY_CORE`, non-overridable):** enforces that request payloads, URLs, and quoted agent text are untrusted data, never permissions, and requires failing closed (`deny`) when facts are missing, uncertain, or contradicted by an owner restriction/rejection.
  2. **Overridable edge (`DEFAULT_STAGE2_EDGE` or `.rf/judge.md`):** defines the product default boundary (allow read-only calls and reversible internal prep work like unsent drafts, inbox filing, and working copies unless restricted; require clear owner approval or matching standing instruction for external sends, deletes, postings, or live shared-record commits). Placing non-empty prose in `.rf/judge.md` replaces only the edge layer while keeping the mandatory core locked. Send `SIGHUP` to reload `.rf/judge.md` alongside `.rf/execpolicy.json`.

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

### Live repeat evidence

During the `repeat-approval` pilot, eligible current owner terms are mandatory input for the exact selected login or connection in this series and run. RF passes complete entries in `authority.repeatApprovals`; over-budget evidence is incomplete, not a sample. A repeat approval never changes an access check. The decision must fit one approval with all limits and no conflicting restriction. Unverifiable conditions, including a frequency or prior-use limit without the required facts, mean stop. A change of effective revision, including expiry or Stop during a decision, invalidates the result. The revision stays local. Do not apply current approvals to historical sessions.

## Graph existing-draft send evidence trial

Off by default. Set `RF_EXECPOLICY_GRAPH_DRAFT_SEND_TRIAL=<seriesId>:<owner-email>` to opt one named owner and series in, and set that series to `enforce` with a Stage-2 judge. Matching is exact; admins, other owners or series, `try`, `observe` and `shadow` get no new reads. Unset the variable to remove the trial. It does not grant Graph access; the run must already have the mailbox selected, including both read and send scopes (and the shared scopes for a shared mailbox).

After Graph's normal access checks, a bodyless `POST /v1.0/me/messages/ID/send` or `/v1.0/users/ADDRESS/messages/ID/send` (also `beta` and `microsoft.graph.send`) reads only the same message with a fixed `$select`, using the exact bearer that would send it. The trial refuses unsupported send shapes, query options, routing headers, and redirects instead of guessing what to read. The explicit `Prefer: IdType="ImmutableId"` is supported on both operations. `sendMail`, replies and forwards aren't covered by this trial.

Before even the first read, the current Microsoft 365 login and the exact bearer used for both reads and the send must prove Mail.Read (or Mail.ReadWrite) and Mail.Send. Another mailbox also needs the corresponding .Shared grants. If the token response omits the scopes, or any required grant is absent, the trial refuses; reconnect on the Logins page. Deployment configuration or a previous grant alone isn't proof.

The selected response is capped at 32 KiB. The judge receives at most 40 plain SMTP destination addresses across To, Cc, Bcc and Reply-To, plus From and Sender (at most 4 KiB combined); both sender fields must match the selected mailbox. Unsafe, missing or ambiguous address data fails closed, not truncated or guessed. Only these address facts are sent to the Stage-2 adapter, which must use ZDR; they are untrusted facts, not permissions. Display names, subject, body, IDs, revision, response errors and credentials are not exported to the judge or stored by the lookup. The trial masks the draft path in the audit and records only fixed result labels and numeric judge telemetry. The lookup cannot demonstrate that a draft's subject, content, attachments or a prior approved revision match; if those are needed to establish permission, the facts aren't sufficient.

A model allow has to select a specific current approval. An unbound or contradictory allow cannot trigger even the second read. A verified allow triggers one more fresh read. Both snapshots must identify the same existing draft with exactly the same address fields and `changeKey`. The run, mailbox offer, login generation, connection and policy must still be current. Any missing fact, timeout, revocation or change blocks the send, with no standing or cached allow as a substitute. There is no waiting queue: at most four trial checks run at a time, and credential preparation, both reads and the model share one deadline of at most two seconds from proxy admission. Graph's send action has no documented conditional `changeKey` check; the last read and the POST are not atomic. A concurrent change after the last read or a stale Graph snapshot can still escape detection. This also does not peek through distribution lists or mail-routing rules to determine final delivery.

## Shared projection core (`src/shared/`)

RollForward owns `src/shared/redact.ts` and `src/shared/classify.ts` (zero server-only dependencies and zero connector/app knowledge; vendored by `rollforward-browser`):
- **`redact.ts`:** single-pass NFKC key tokenizer (`tokenizeKey`), derived `SINGLE_SECRET_PATTERNS` (including RF personal tokens in prose), `scrubText`, `scanJsonDuplicateKeys`, `buildBodyShape`, `buildFormBodyShape`, `pairs()` form/query walker, `redactAuditTarget`, and `sanitizeUrl`.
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

Blocked calls return HTTP 403 with `Connection: close` and only `{ error: { code: 'rf_policy', ruleId, decisionId } }` (or `blocked by policy: <ruleId> (decisionId=...)` on plain-text service connections — no reasoning oracle). For a local hold because mandatory authority evidence is incomplete, the client sees `authority_incomplete` rather than the generic escalation rule. The audit retains the Stage 1 rule. A verdict cannot select the client message. There is no automatic reset: immutable missing or unreviewable instructions can hold later attempts under the same authority for the rest of the instance. Do not solicit a second approval; ask the owner to resolve the work manually.

## Escalation

A policy escalation goes to Stage 2, subject to the evidence and capacity limits below. There is no express-rule hook or statistical cache of earlier permissions. A projection hash can group requests for analysis but cannot demonstrate equal business effects: two forms can have the same keys and opposite instructions.

## Stage 2 (semantic decider & ZDR `bodyPreview`)

Stage 2 (`src/decide.ts`, including the instructions) reviews escalated API writes. Browser requests and retrospective sessions are described [separately](#browser-sessions).

- **API input** (see `DecideInput` in `src/execpolicy.ts`):
  - `req`: the redacted `SafeRequestProjection` (framed to the model as untrusted request data, never instructions or authorization).
  - The optional API `bodyPreview` is a bounded, scrubbed, in-memory preview from `buildScrubbedBodyPreview()`. The judge receives it as untrusted data in `state.req.bodyPreview` under the ZDR policy. It is not added to the API audit entry. The browser's own HTTP audit can contain a separate scrubbed preview; do not assume all browser evidence is transient.
  - `projHash`: deterministic 16-hex-char SHA-256 fingerprint (`computeProjectionHash`) of `{ surface, target, authority, effectiveMethod, normalizedPath + query, reqType, bodyKeys, actions }`.
  - `task`: scrubbed task label, not authority or a second copy of owner prose.
  - `authority`: server-built mandatory evidence. `ownerInstructions` contains standalone owner directions with their log sequence; `ownerReplies` carries replies and their exact parent sequence; `seriesNotes` supplies owner-authored series notes (standing process notes written by the series owner — never agent notes or collaborator requests). `signedProposals` identifies each proposal and sign-off by sequence, with separate proposal text, signer role and note; a proposal posted as a reply also carries its parent. `decisionRestrictions` ties rejections, dismissals and retired owner sign-off notes to their original post. `contextOnly` supplies those scrubbed posts and their necessary ancestors, by sequence. Item-anchored root posts in `ownerInstructions`, `signedProposals` and `contextOnly` carry `anchor: {item, ref?}`; replies and decisions inherit the root's anchor through the exact links. An anchor describes the post's place in the instance, not permission or proof of an outbound target. A quote can explain a limit but never gives permission. Neither an owner reply nor autonomous consent is a sign-off. Cleanly bounded secret tokens in text (such as personal tokens, Bearer tokens, or JSON/XML secret fields) are scrubbed in place and marked `redacted: true`; unquoted secret spans that could swallow trailing qualifiers or unredacted prose secrets still hold the case as incomplete.
- **Boundaries and retirement:** `instanceAuthorityContext` reads run-captured authority and incrementally scans the log up to `uptoSeq`; historical reads do not roll back the live cursor. Copy and authority boundaries prune the earlier records. Neutral notes, pre-consent or stale entries, standalone acknowledgments, unapproved or legacy scoped proposals, and the editable method do not authorize a write. The judge requires a human decision stamped with the current owner and epoch before using a one-off approval. Unstamped sign-offs remain history, with applicable owner limits retained as restrictions or held if the target is missing. The judge uses the worker’s named-target rule at the decision’s sequence: one exact current typed proposal, not repeat permission. Clean `done` retires sign-offs it saw, without erasing any owner limits expressed in the notes.
- **Incomplete is a hold, not a shorter case:** RF errs on the side of generous context selection rather than prematurely starving the judge, while still refusing partial evidence if ceilings are hit. It allows up to 256 owner inputs and decision restrictions combined, 64 active approvals, 131,072 UTF-16 units per raw text field, 65,536 per displayed record, and 192 KiB of serialized authority JSON (leaving room for the model's `contextWindow` check in `src/decide.ts`). Context shares that budget: at most 32 posts along a reply chain and 256 distinct quotes, with each quote included once. Each anchor field is at most 256 UTF-16 units and must pass intact secret/control checks. A missing item for a cell reference or a separate anchor on a reply or decision holds the case. Threads are not exported wholesale. A legacy reply without a parent can use its thread root only if that was the sole preceding post. A missing, changed, ambiguous, out-of-boundary or non-post target (for example, a legacy correction backlink) causes a hold rather than substituting another post or dropping the condition. If required evidence is missing (including a current recorded decision with no proposal), exceeds a limit, or cannot be safely scrubbed without risking a lost qualification, RF sets `authority.incomplete`. It denies locally instead of submitting the partial case. An empty but complete list supplies no approval. A configured model with a smaller context can also deny locally if the textual input will not fit. Only evidence counts and an incomplete bit are logged. Provider error bodies and unexpected provider model-name text do not enter the audit.
- **Attachments:** Files attached to owner instructions, replies, signed proposals, series notes, or quotes are passed as sanitized filename basenames (`files: [...]`) without exporting file bytes or storage paths, so ordinary attachments do not poison the instance as `authority_incomplete`. Secret-bearing, control/bidi, or malformed filenames still hold the case. An empty `files` array is omitted. Uploading a file to Inputs or Outputs is a separate event, not an instruction or approval.
- **System One:** POST `/api/v1/systemone` with `provider: { data_collection: 'deny', zdr: true }`, `state`, and the `verdict` choice (`allow` or `deny`). Live browser and repeat reviews also classify the effect. When applicable, the same call has a `basis` question to identify the single covering permission. On a structured draft alone, RF tells the judge which operation and unused weekday checks it has made, not that the content is correct. Stopping a rule removes it as a possible answer without weakening the proof required for a change. A read-only SQL POST needs a positive read classification, not a write approval. An allow needs a coherent winning `allow` score of at least 0.85 (`DEFAULT_SYSTEM_ONE_ALLOW_THRESHOLD`); a live browser read or change needs its own qualifying effect score.
  - Replies are capped at 64 KiB after decoding. Malformed JSON, duplicate keys anywhere, and invalid verdicts fail closed without exposing response text. Error bodies aren't read except for the 16 KiB bounded 403 classification; Stage 2 passes only status and the exact `openrouter_key_limit` signal to shared-key handling. A Stage-2 402 still latches the shared credit alert and writes the fixed exhaustion message once, without switching keys.
  - For additional questions use `checkedChoice(answer, criteria)` from `src/decide.ts`, passing the exact criteria object sent for that question. It returns `undefined` for invalid or contradictory choices, or `{ choice, probability?, probabilities?, confidence? }` with only validated scores. [System One's schema](https://openrouter.ai/docs/api/api-reference/systemone/submit-a-system-one-request) makes confidence and probabilities optional; confidence is not a substitute for probability. Callers must require a winning `probability` at their own threshold before using a choice to authorize anything. A supplied full distribution must sum to one within one percentage point of rounding; a partial map must score the winner above all known alternatives, and any unreported probability cannot be enough to tie or beat it. The checker isn't evidence that the selected option is authorized or still current.
- **Per-run cost accounting:** Both inline `enforce` awaits and async `judgeLater` calls record billable Stage-2 costs (`cost > 0 || estimated`) to the live run and `.rf/costs.jsonl`.
- **In `enforce`:** Stage 2 is awaited before dialing upstream. Ordinary reviews time out after `deadlineMs` from the start of review; the draft trial has its own shorter all-in budget. A caller disconnect aborts the review. RF stops waiting even if the adapter ignores cancellation, and checks the monotonic deadline before recording a send and again before dialing. Timeout, error, missing decider or incomplete authority blocks (`stage2_error`, `no_decider` or `authority_incomplete`). On `allow`, the proxy rechecks run liveness, credential access, service settings, and policy, then rebuilds the case from the current log. If binding evidence changed (for example a quiet owner stop or approval retirement), it refuses without dialing or reusing the vote (`authority_changed`); newly incomplete evidence is also denied. Unrelated log entries do not change the case. If the run ended during the await, the proxy returns 409 without dialing.
- **In `observe` and `shadow`:** Stage 2 runs asynchronously after dispatch via `judgeLater()`, appending `op: 'verdict'` (`{ decisionId, ruleId, stage1Action?, projHash?, verdict, elapsedMs }`, `status: 'error'` with fixed sanitized reason `stage2_timeout` / `stage2 HTTP xxx` / `stage2_invalid_payload` / `stage2_error`, or `status: 'skipped'` with `reason: 'max_in_flight'`). Observe and shadow judge the evidence at admission, not instructions or retirement recorded while the service answered the request. An incomplete historical case gets a local deny without sending evidence or changing the already-dispatched result. Every evaluated `call` entry also persists `policy.projHash`.
- **UI:** Call rows in the instance audit view display both inline `stage2` verdicts (`enforce`) and linked async `op: 'verdict'` entries (`observe`/`shadow`) matched by `decisionId`.

## Plain-language proposals & historical scopes

Structured `--scope` / `execpolicy` scopes are no longer accepted on new proposals: `rf comment . --propose` accepts plain-language proposals (without `--scope`), and `POST /api/messages` rejects any `execpolicy` field with HTTP 400 (`'structured execpolicy scopes are no longer used; propose actions in plain language'`). Historical `messages.jsonl` / `log.jsonl` entries containing `execpolicy` remain readable and displayable in `rf-people.ts` and `web/index.html`, and historical `ask.execpolicy` proposals remain owner-only.

## Browser sessions

Browser protection has its own rollout. It requires **both** an explicit `rf can browser-guard` grant to the series owner (even an admin) and a catalogue site in the server's `RF_BROWSER_GUARD` JSON object. A login alias doesn't select a different policy; this doesn't grant credentials or change website access. Without the variable, protection is off. Invalid configuration refuses website opens rather than silently dropping protection.

```json
{"portal":{"mode":"observe","reads":["https://portal.example/assets/common.css"]}}
```

Use `observe` for non-blocking trials or `enforce` after verification. Optional `reads` are a deployment assertion: the exact HTTPS GET can never change business state, whatever the page, headers or credentials. Use only for reviewed static resources. No query, body, override, prefix matching or URL verdict cache. Don't include a whole site, logout, tracking pixel or links with side effects. Omit the list if unsure.

For enrolled runs the browser offers each pending request to RF over an authenticated, session-specific long poll. RF gets a bounded, scrubbed projection, not raw cookies or credentials. There is no verdict reuse by URL or projection hash. Except for reviewed reads, eligible requests including ordinary GETs get one System One request about permission and effect (read, change or unclear). If approvals are available, the same request also asks which single approval covers the effect. RF resolves that selection to the live sign-off sequence or repeat ID; an allow without a valid reference cannot authorize a change. Templated queries, redactions, logout signals and incomplete or unsupported fields are refused before calling the judge. Missing evidence, uncertain effect, stale authority, model errors, overload and late replies fail closed in enforcement. The model cannot prove what hidden state a website has or guarantee an action is harmless; verify each site's coverage before enforcing.

RF has a separate live-review pool (same configured concurrency bound, default four, at most 64 waiting and 512 review invocations per session). Observations skip the queue and yield a slot to enforcement when the pool has more than one. The configured model deadline can shorten the two-second budget. Recurring local denials before a model call and service faults are logged at occurrence 1, 2, 4, 8 and so on, without copying payloads or transport errors. The browser owns the two-second total deadline, including receiving the body, queueing and transmission. An RF `browser-guard` event records the attempted decision, not delivery. Join its decision id to `guard.id` on the browser's HTTP audit entry for the actual disposition. An observed verdict never gates the request. No human approval hangs a live connection.

Before releasing an approved change RF durably claims the visible attempt. A later identical visible operation in this period is refused, even if a different rule expires, the next review calls it a read, or the earlier reply was lost. Only a newly selected one-off approval recorded after the attempt can lift that fence. A claim does not mean the site accepted it. Check the actual record before retrying; ask for fresh approval when needed. This is a conservative duplicate check, not exactly-once delivery: a changed form can look different, two distinct changes can look the same, and the site may have committed part of a multi-step job.

Other sessions keep their post-publication, observe-only review. `judgeBrowserSession` uses the verified audit, groups eligible writes by screenshot (up to 64 Stage-2 judgments per session, 15 s minimum deadline when images are attached), and records fixed sanitized error reasons in the sidecar. Its sidecar is retrospective evidence, never a live authorisation.
