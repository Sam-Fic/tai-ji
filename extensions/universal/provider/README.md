# @zhushanwen/pi-provider

Provider runtime extension for Pi — merged from `provider-aggregation` + `provider-live-sync` + `network-proxy` + `retry-rules` (W6).

## Subsystems and sub-switches

`mandatory-extensions.json` declares four `features` (all default on); toggle via `npm:@zhushanwen/pi-provider#<featureId>`.

| Sub-switch | Subsystem | When off |
|---|---|---|
| `routes` | Model aggregation routing (virtual models from `providers.json` `routes` domain; `/quota-wait` + `quota_wait_arm` belong to this subsystem) | No virtual model registration, no route evaluation, no quota watch |
| `quotaWatch` | Quota watch (only meaningful with `routes` on): `/quota-wait` command, `quota_wait_arm` tool, hint injection, watch reconcile hooks | Routing unchanged; watch command/tool/hooks absent |
| `networkProxy` | LLM network proxy: `globalThis.fetch` wrapper with per-hostname rules (http/https/socks5) + request counters | No fetch wrapper, no turn hooks |
| `retryRules` | Retryable error rules: `message_end` rewrite appends the `[taiji-retry:` marker so throttling-class errors enter pi's native retry loop | No `message_end` rewrite handler |

Snapshot refresh (`session_start` local refresh with `models.json` guard), provider instance bridge and the `__taiji_refresh_models__` internal command always run — they have no sub-switch.

## Layout

- `src/aggregation/` — routes config reader, per-request route evaluation, virtual model registration
- `src/quota-watch/` — quota watch state machine, CLI entry (`cli/cli-main.ts`) and arm service (depends only on the pure `aggregation/router.ts` evaluator)
- `src/live-sync/` — model snapshot refresh + provider instances bridge
- `src/network-proxy/` — fetch wrapper / dispatcher / stats
- `src/retry-rules/` — message_end rewrite rules
- `skills/` — four ext-config skills (aggregation / live-sync / network-proxy / retry-rules)
- `e2e/` — quota-watch probe scripts

## Configuration

- `config/network-proxy-ext-config.json` (startup placeholder + runtime RMW)
- `config/retry-rules-ext-config.json` (startup placeholder + runtime RMW)
- `providers.json` `routes` domain (read by aggregation)
