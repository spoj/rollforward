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
