# Run routing

Every run starts with one selection. The built-in row is `{"global":1}`. Global follows the deployment's existing `RF_MODEL`, `RF_THINKING` and Pi arguments. The selected configuration lasts for the whole worker session, including steering. A table change affects later runs. The policy judge, browser, wake scripts and auxiliary model requests keep their own settings.

## Publish a table

An admin reads `GET /routing` for the current `revision`, `policy`, built-in `default` row and resolved `global` configuration. A fresh server has revision `default` and policy `null`. Use the series ID and epoch from `GET /api`. Grant the owner the `routing` capability with `rf can routing --add EMAIL` for a pilot, including for an admin. Inspect grants with `rf can routing --json`.

Send a complete replacement to `PUT /routing`. This example gives one challenger 5% of scheduled runs in a single series during a one-week study. The series ID is illustrative.

```json
{
  "revision": "default",
  "policy": {
    "version": "study-1",
    "effectiveAt": "2026-12-16T00:00:00Z",
    "expiresAt": "2026-12-23T00:00:00Z",
    "series": { "example": { "epoch": 1, "stakes": "standard" } },
    "configs": {
      "neon-medium": { "provider": "openrouter", "model": "google/gemini-4-neon", "thinking": "medium" }
    },
    "rows": [
      { "seriesId": "*", "stakes": "standard", "kind": "scheduled", "weights": { "global": 0.95, "neon-medium": 0.05 } }
    ]
  }
}
```

A stale revision or changed series epoch returns 409. Read again before editing. A malformed policy returns 400 and leaves the previous one in place. To return all future runs to global, send `{"revision":"<current revision>","policy":null}`. Changes use the existing administrator audit. Keep secrets and personal data out of IDs. The table is limited to 1 MiB, 256 series and 32 additional configurations. Configuration IDs name unique OpenRouter model and thinking pairs supported by the installed Pi catalog. Check provider availability separately before a study.

## Choose once

- Only listed series at the supplied epoch qualify. A grant alone changes nothing. Private model keys, custom Pi arguments, critical stakes and recovery runs stay on global. Missing, malformed, future or expired tables also resolve to global.
- The stakes are `low`, `standard` or `critical`. A wake marked for recovery is `repair`. A scheduled wake without the immediate flag is `scheduled`. Everything else is `interactive`.
- First look up the series, stakes and kind, then `*` with the same stakes and kind. If both are missing, use global. Each row's finite nonnegative weights must sum to one. They are final probabilities. Any learning or posterior sampling happens offline.
- An assigned run uses a single uniform draw from a hash of policy revision, instance ID, run number and selection time. The log records the draw, the row weights, the selected ID, the probability of that choice and the resolved model and effort. A fallback records a global probability of one. A provider failure uses the ordinary run failure path.

## Read results

Use the instance log or `GET /api/runs?since=<UTC timestamp>` with existing workspace permissions. For a new run, join on `route.seriesId`, `route.epoch`, `route.instanceId` and `run`. The route includes the kind and selection status. A matching policy supplies a version and revision hash. Keep the published table with the study.

`actual` groups Pi assistant turns by reported provider, model, response model, requested effort and provider effort. It counts errors and token usage. Missing provider effort stays unknown. A zero reasoning count with no reasoning reports is also unknown. A cut run may have no summary. The ordinary run cost can include other calls. Compare randomized groups by assignment and separately track failures, missing reports and differences between assignment and execution.

Wake provenance includes `gate` and, when available, `previousStops`. Identical stop messages can share one log entry. Use the streak count on the next wake as a count of prior skips, avoiding double counting. A pending streak can be incomplete. A logged stop has no model assignment.

For API checks join `call.policy.decisionId` to the asynchronous `verdict`, or use the inline Stage 2 result. Browser evidence is on the existing session policy sidecar. An absent `evidence` field means no counts were recorded. A count of zero means an empty list. Counts do not establish approval or policy accuracy.
