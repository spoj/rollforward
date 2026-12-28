# Run routing

Each series, including a one-off task, stores its own set of relative weights. Each choice is one model and thinking level. There is no accuracy tier or enrollment list.

When a series is created, it gets a copy of the platform default. Changing the default later does not change existing series, even when they start a new period. Weights follow the series through renames, moves and ownership changes. They do not change permissions, approvals or schedules.

Shared-key scheduled and interactive runs on the same **instance** use the same draw for one Hong Kong calendar day while the odds stay the same. The server uses admission time, not a scheduled or queued time or the label of the instance. Midnight gives the next admission a new draw, not necessarily a different model. Different instances of a series draw separately. Recovery and runs admitted with a personal key use **Main** with probability one, without changing the day's draw. The worker keeps its configuration through steering, even past midnight. Changing the series' odds gives the next admission a fresh draw. Restoring the previous odds the same day restores that draw. Reordering the keys, changing 60:40 to 6:4, adding a zero weight or editing a different series doesn't redraw. Each admission resolves the choice against the latest model configurations. The policy judge, browser, wake scripts, credentials and auxiliary model requests keep their own settings. A provider failure uses the ordinary run failure path.

## Change one series

An admin or an owner of the series' current **workspace** can read and change its weights. Owning the series does not grant that right. These controls are API-only.

1. Find the series ID in `GET /api`. Read `GET /api/series/ID/routing` for `revision`, `configs` and `weights`.
2. `PUT /api/series/ID/routing` with the revision and the complete set of weights for that series. Only configured IDs are allowed. For example, if `main` and `extra` are configured:

```json
{"revision":"<series routing revision>","weights":{"main":19,"extra":1}}
```

This means 95% Main, 5% extra. Omitted IDs have no share. Weights must be finite, nonnegative and have a positive finite sum. The API stores the ratios you submit. A change to the weights, configuration list or workspace invalidates an outstanding edit. Read again after a 409. Archived series and workspaces are read-only here.

## Configure the platform

Admins use `GET /routing` for the full table and its separate revision. The installed OpenRouter catalog in `models` reflects Pi support, not availability on a particular key. Up to 32 distinct model/effort pairs including `main` can be configured.

`PUT /routing` replaces the configurations, creation template and weights for **every** series, including archived series and tasks. Include the exact current set of series IDs. For example, on a deployment with only two series:

```json
{
  "revision": "<full table revision>",
  "policy": {
    "configs": {
      "main": { "provider": "openrouter", "model": "anthropic/claude-opus-5.5", "thinking": "high" },
      "extra": { "provider": "openrouter", "model": "anthropic/claude-opus-5.5", "thinking": "xhigh" }
    },
    "default": { "main": 1 },
    "series": {
      "1842a0e00103": { "main": 19, "extra": 1 },
      "3d6b524a069b": { "extra": 1 }
    }
  }
}
```

After a 409, read again and reconcile changes, including newly created series. To retire a model remove its ID from every row and the template before dropping the configuration in the same submission. Recheck the resulting percentages: the remaining weights are normalized. Learning stays offline.

The first writable startup imports previous settings. See [deployment and rollback](deploy.md#rolling-back). `GET /routing` reports a validation problem in `error`. Missing series weights are reported as `null`, not the template. An ordinary run without a valid row or configuration uses stock Opus 5.5 High and records status `invalid`.

## Read results

Use Audit, the instance log or `GET /api/runs?since=<UTC timestamp>` with existing workspace permissions. Join on `route.seriesId`, `route.epoch`, `route.instanceId` and `run`. The route records kind, status, normalized weights, selected ID, probability, resolved configuration and any draw. For new runs `route.hash` is the **series** routing revision, not the full table revision. For an ordinary assignment, `route.drawDay` is the admission date in Asia/Hong_Kong (`YYYY-MM-DD`). The server sorts the weight keys before building the probability object, then walks its positive entries in JavaScript property order: `odds = Object.entries(route.weights).filter(([, w]) => w > 0)`. The draw is the first 48 bits of SHA-256 of `JSON.stringify([route.instanceId, route.drawDay, odds])`, read big-endian and divided by 2^48. In v0.26.2 the array omitted the odds. For a fixed policy, count one draw per instance and day, not one per run. Link later repair costs without counting them as fresh assignments. Old entries have no draw day and keep their original per-run selections. Keep the published configurations with the study.

`actual` groups Pi assistant turns by reported provider, model, response model, requested effort and provider effort. It counts errors and token usage. Missing provider effort stays unknown. A zero reasoning count with no reasoning reports is also unknown. A cut run may have no summary. The ordinary run cost can include other calls. Compare randomized groups by assignment and separately track failures, missing reports and differences between assignment and execution.

Wake provenance includes `gate` and, when available, `previousStops`. Identical stop messages can share one log entry. Use the streak count on the next wake as a count of prior skips, avoiding double counting. A pending streak can be incomplete. A logged stop has no model assignment.

For API checks join `call.policy.decisionId` to the asynchronous `verdict`, or use the inline Stage 2 result. Browser evidence is on the existing session policy sidecar. An absent `evidence` field means no counts were recorded. A count of zero means an empty list. Counts do not establish approval or policy accuracy.
