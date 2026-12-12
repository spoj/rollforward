# Run routing

Every series and one-off task starts at **Standard**. The accuracy priority describes the work and follows it through ownership and workspace changes. It guides model selection without changing permissions, approvals or scheduling. There is no enrollment list or expiry.

| Accuracy priority | API `stakes` | Example |
| --- | --- | --- |
| Flexible | `low` | A preliminary draft that will be reviewed |
| Standard | `standard` | Most work |
| High | `critical` | A final payment calculation |

All three tiers initially give **Main** 100%. A shared-key scheduled or interactive run draws once from its tier when admitted. High priority, recovery and personal-key runs always use Main with probability one. The selected configuration lasts for the whole worker session, including steering. Changes apply to later runs. The policy judge, browser, wake scripts, credentials and auxiliary model requests keep their own settings.

## In the web app

Open **Series settings → Accuracy priority**, choose a priority and click **Save priority**. The series owner and admins can do this. Anyone who can see the series can see its tier.

Audit shows the tier, effective weights, chosen model and effort for each new run. The web app has no global routing controls.

## API

- Read `stakes` and `epoch` from `GET /api`. A series owner or admin with access can send `{"stakes":"low","expectedStakes":"standard","expectedEpoch":1}` to `PUT /api/series/ID/stakes`. Archived series are read-only. A stale tier or epoch returns 409. Changing a tier starts no run and leaves consent and epoch alone.
- Admins read `GET /routing` for the current `revision`, `policy` and the installed OpenRouter model catalog with supported thinking levels. The catalog reflects Pi support. It cannot establish availability on a particular key.
- Send a complete replacement to `PUT /routing` with that revision. Re-read after a 409. Keep the previous policy to restore it later using the then-current revision. To return to 100% Main, keep the configurations and replace each tier’s weights with `{"main":1}`. Null and the old pilot format are rejected.

For example, the following would give **all Flexible runs on the shared key** a 20% chance of extra-high effort except during recovery. Substitute the current revision before use.

```json
{
  "revision": "<current SHA-256>",
  "policy": {
    "configs": {
      "main": { "provider": "openrouter", "model": "anthropic/claude-opus-5.5", "thinking": "high" },
      "extra": { "provider": "openrouter", "model": "anthropic/claude-opus-5.5", "thinking": "xhigh" }
    },
    "tiers": {
      "low": { "main": 0.8, "extra": 0.2 },
      "standard": { "main": 1 },
      "critical": { "main": 1 }
    }
  }
}
```

Up to 32 distinct model and effort pairs, including `main`. Each tier's finite nonnegative weights sum to one. High priority (`critical`) requires 100% Main. These are final probabilities. Learning or posterior sampling happens offline. The draw comes from a hash of the policy revision, instance ID, run number and selection time. A provider failure uses the ordinary run failure path.

A writable server imports the deployment model and effort once when `.rf/model-policy.json` is absent. See [deployment and rollback](deploy.md#rolling-back). If the saved file is unreadable or invalid, the server reports revision `invalid` and uses the stock Opus 5.5 High configuration until an admin saves a valid table. Invalid assignments carry status `invalid`.

## Read results

Use the instance log or `GET /api/runs?since=<UTC timestamp>` with existing workspace permissions. For a new run, join on `route.seriesId`, `route.epoch`, `route.instanceId` and `run`. The route records the kind, stakes, status, policy hash, effective weights, selected ID, probability, resolved configuration and any draw. Keep the published table with the study.

`actual` groups Pi assistant turns by reported provider, model, response model, requested effort and provider effort. It counts errors and token usage. Missing provider effort stays unknown. A zero reasoning count with no reasoning reports is also unknown. A cut run may have no summary. The ordinary run cost can include other calls. Compare randomized groups by assignment and separately track failures, missing reports and differences between assignment and execution.

Wake provenance includes `gate` and, when available, `previousStops`. Identical stop messages can share one log entry. Use the streak count on the next wake as a count of prior skips, avoiding double counting. A pending streak can be incomplete. A logged stop has no model assignment.

For API checks join `call.policy.decisionId` to the asynchronous `verdict`, or use the inline Stage 2 result. Browser evidence is on the existing session policy sidecar. An absent `evidence` field means no counts were recorded. A count of zero means an empty list. Counts do not establish approval or policy accuracy.
