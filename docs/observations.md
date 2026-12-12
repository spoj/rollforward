# Measuring runs without steering them

## Shadow routing

The policy reader only proposes a configuration. RF_MODEL and RF_THINKING still control Pi. No policy field can select a live worker, start a run, change execution policy or change a wake.

For a comparison, place a complete JSON file at `.rf/routing-shadow.json` by atomic rename (1 MiB maximum). Keep the file used for each version for analysis. Removal returns to global-only observations. Example:

```json
{
  "version": "pilot-1",
  "effectiveAt": "2026-12-01T00:00:00Z",
  "series": { "abc123def456": { "epoch": 1, "stakes": "standard" } },
  "configs": {
    "oh": { "provider": "openrouter", "model": "anthropic/claude-opus-5.5", "thinking": "high" },
    "nm": { "provider": "openrouter", "model": "google/gemini-4-neon", "thinking": "medium" }
  },
  "rows": [
    { "seriesId": "*", "stakes": "standard", "kind": "scheduled", "weights": { "oh": 0.5, "nm": 0.5 } }
  ]
}
```

Only listed series at the matching ownership epoch enter the comparison. Use the series ID and epoch from the listing. The stakes field is an offline pilot annotation, one of low, standard or critical. Immediate wakes and human triggers are interactive, scheduled wakes are scheduled, and explicit OOM retries are repair. Only the same stakes and kind match. A series row wins over the shared * row.

Configurations must be distinct model and thinking pairs supported by the installed Pi OpenRouter catalog. Catalog presence does not establish account access. Weights are nonnegative, sum to one and name declared configurations. The policy hash, instance, run number and start time fix the draw for replays. Missing, invalid, out-of-scope, future and unmatched policies give no alternate choice.

## Admin export

`GET /observations?day=YYYY-MM-DD` streams one UTC day of newline-delimited JSON from `.rf/observations/`. Only an authenticated admin can read it. Missing days return an empty body. Days are excluded from automatic startup backups. For an interval spanning midnight include the adjoining day for late results. Files stay on disk until the operator removes closed days. Set `RF_OBSERVATIONS=off` to stop new recording. Storage or parsing failures drop diagnostics without interrupting work.

- `decision` records the global launch baseline with probability one. A separate shadow choice is hypothetical. Every proposal identifies the policy by version and SHA-256. It does not set the worker, alter cache settings or invoke another model.
- `result` records observed Pi assistant turns by model, response model and reported thinking levels, including changes and errors. An absent field means unreported. Reasoning tokens are included in output tokens. Auxiliary proxy calls do not identify the worker. Counts cover this run's entries through completion, including attempted sends. They are clues for review, not success or safety labels.
- Join on instance, run number and decision `at` = result `startedAt`. A crash can leave a decision without a result. Use the ordinary run log for recovery and billing reconciliation. Do not credit the counterfactual choice with the actual worker's result.

## Wakes

`wake` records each completed check, including consecutive stops that share one user-visible message, and direct dispatches after authorization. A check can stop, continue, hit a deadline or fall back. The compact reason distinguishes missing scripts, stale or invalidated indexes, preparation failure, timeout and script failure. Direct dispatches distinguish a deadline, recurring backstop, immediate wake, bypass and absent check. The disposition records a skip, request, closed target or wake. A wake can join pending work. Match by schedule and time rather than assuming one run per wake. Canceled or deferred checks have no completed decision.

## Execution policy

- API `policy` includes the mode, rule, decision ID, redacted projection hash, HTTP status and whether a send attempt was logged. An in-line result appears under `inline`. Join asynchronous `verdict` events by decision ID, even across UTC days. Error, unavailable, skipped and missing decisions are separate from explicit denials. A repeated projection in one run is a clue to retries, not proof of identical intent or payload.
- `browser-policy` summarizes a completed sidecar in observe mode. Count the latest record per instance, run and hashed session. Writes, distinct projections, judge calls and outcomes by write can differ because the judge groups writes. No screenshot, site, text, request body or flag details are exported.
- `evidence` counts owner instructions and signed proposals in the supplied authority context. Absent means the context was not built. Zero means no such evidence reached that decision. Neither is permission to act. Cross-period rules require separate verification.
