# @zhushanwen/pi-base-tool-enhance

## 0.14.6

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 0.14.5

### Patch Changes

- e606d75e52: bash: detached background tasks + pending-hold aware guidance

  Adds the `detached` parameter to the bash tool (`background: true, detached: true`): the task starts without completion notification and without holding the agent round open — for servers/watchers whose completion nobody awaits; check progress with bash_output. Built-in force-background longrun patterns (dev servers, watch jobs, tail -f, ngrok — commands with no natural exit point) are now classified detached automatically; test-group and project/user patterns stay blocking. Blocking tasks register in the pending system as before (the pi engine's new round-harvest gate counts them); detached tasks skip the pending system entirely, so registry/bash_output/bash_kill management surfaces are unaffected.

  sleep-poll rejection guidance is now host-aware: in subagent processes (TAIJI_AGENT_SUBAGENT=1) it explains that ending the turn keeps the round open until pending tasks finish (completion wake resumes it) and suggests collect_results for inline waiting; interactive sessions keep the existing wording.

## 0.14.4

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@2.0.0 → @zhushanwen/extension-protocol@3.0.0, @zhushanwen/pi-delivery-port@0.6.0 → @zhushanwen/pi-delivery-port@0.7.0, @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0, @zhushanwen/subagent-core@5.0.0 → @zhushanwen/subagent-core@6.0.0, @zhushanwen/pi-pending-notifications@0.12.10 → @zhushanwen/pi-pending-notifications@0.13.0)

## 0.14.3

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.14.2

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.14.1

### Patch Changes

- d4d02f9b5: chore: refresh dependency range (triggered by @zhushanwen/subagent-core@4.0.0 → @zhushanwen/subagent-core@4.0.1)

## 0.14.0

### Minor Changes

- 31bf5fee3: Bash tool guards against the recurring high-time task patterns.

  - Force-background whitelist now matches commands with env prefixes (`TAIJI_X=1 npx vitest run`, `env -u K cmd`, quoted values), reads project-level patterns from `configs/base-tool-enhance.json` (found by walking up to the nearest `pnpm-workspace.yaml` / `.git`), and keeps explicit single-file test runs in the foreground while full suites, globs, `--coverage` and `--watch` still go to the background.
  - A whitelisted command with a lossy output pipe (`| grep` / `| rg` / `| tail` / `| head` and no `tee` in the same pipeline) is refused with the one-step alternative instead of running with a log that only holds the filtered fragment.
  - Foreground commands whose output is truncated by such a pipe keep a `<taskId>.log` holding the untruncated copy of the piped output, and the result names it, so a truncated result can be recovered by grepping the log instead of re-running the command; output discarded before the pipe is not captured — rerun without the pipe when the full output is needed. Stale task logs are reaped after 7 days on session start and before each new foreground log (never for logs referenced by a running task).
  - A bare `sleep`, or a loop that only polls this session's own background task logs / `ps` / `jobs`, is refused while the session has waitable background work; the result tells the agent to end the turn and let the completion notification wake it. Readiness loops that probe other files or ports are not affected.

## 0.13.2

### Patch Changes

- ff2ac33ae: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.35.0 → @zhushanwen/extension-protocol@0.36.0, @zhushanwen/pi-delivery-port@0.4.8 → @zhushanwen/pi-delivery-port@0.5.0, @zhushanwen/subagent-core@2.6.0 → @zhushanwen/subagent-core@3.0.0)

## 0.13.1

### Patch Changes

- 32780386e: Background task notification details and pending unregister entries are now validated against their producer schemas at the single construction/write points; payload contract violations fail fast (or surface through the existing reconcile warn-and-retry channel) instead of being silently written to the transcript.

## 0.13.0

### Minor Changes

- 68771ad47: Background bash tasks get a process-level query slot and subagent parity:

  - The extension assembly now mounts the active background task query slot from `@zhushanwen/extension-protocol`: consumers can list active (running/killing) tasks, list ended-but-never-collected tasks, and get a count of evicted unsettled tasks (the LRU can drop unread results, so an empty list no longer means "nothing pending"). The slot is read-only; the consuming structured-output delivery gate uses it to block premature workflow deliveries.
  - Subagent processes now share the main process's background bash semantics: bash idle-to-background conversion no longer silently excludes subagent sessions (the D14 silent downgrade is retired).
  - Secrets are redacted on every echo surface of background commands (command rows and output tails).
  - Reliability fixes for the background pipeline: registry write failures are surfaced instead of swallowed, the idle-conversion marker moved out-of-band and its state file off the command's `$0`-derivable path, the wrap state directory is reclaimed at task termination, multi-line commands and output tails are flattened in protocol rows, and the stale-pidfile wording was corrected.

## 0.12.6

### Patch Changes

- df5ae796f: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.32.0 → @zhushanwen/extension-protocol@0.33.0, @zhushanwen/subagent-core@2.4.1 → @zhushanwen/subagent-core@2.4.2)

## 0.12.5

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 0.12.4

### Patch Changes

- 2cffda2dc: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.13.0 → @zhushanwen/pi-llm-shared@0.13.1)

## 0.12.3

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0, @zhushanwen/subagent-core@2.3.2 → @zhushanwen/subagent-core@2.4.0)

## 0.12.2

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 0.12.1

### Patch Changes

- 20e2d850c: chore: refresh dependency range (triggered by @zhushanwen/subagent-core@2.3.0 → @zhushanwen/subagent-core@2.3.1)

## 0.12.0

### Minor Changes

- ada38ebfc: 前台命令静默转后台后不再自动推送完成通知（2 秒 pid 轮询守望退役）：转后台任务的标记行、bash 工具描述与用户提示改为引导用 bash_output 主动轮询进度，任务终态由 bash_kill / 后台超时 / 会话重启收殓路径落定。

## 0.11.1

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 0.11.0

### Minor Changes

- d2b945a20: 后台任务登记文件读取失败（权限等）从静默按空表处理改为显式上抛：bash_output / bash_kill 会向模型报错，不再伪装成「无后台任务」；登记写回在读失败时停止，避免在空表视图上合并写回静默丢失全部既有条目。

## 0.10.4

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 0.10.3

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0)

## 0.10.2

### Patch Changes

- da658a786: 适配 pi-delivery-port 边沿即投契约：移除 `hasRunningBackground` 攒批条件注入，后台任务完成通知不再等待合批窗口。

## 0.10.1

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0, @zhushanwen/pi-llm-shared@0.11.3 → @zhushanwen/pi-llm-shared@0.12.0)

## 0.10.0

### Minor Changes

- 58a70ebc9: bash 后台任务完成通知改经统一投递端口提交并申报收取键：通知可被 collect_results 批量收取，被等待期间挂起不提前注入；session_start 补发改由投递日志重放承担（原补发标记机制移除）。

## 0.9.0

### Minor Changes

- 796f01b29: bash_output / bash_kill 结果 details 由空改为携带 summary 一行摘要，并新增 TUI renderResult（折叠态显示摘要、展开态显示原文）。

## 0.8.4

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.20.0 → @zhushanwen/extension-protocol@0.21.0, @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0)

## 0.8.3

### Patch Changes

- 993ee907f: Mark bash_output and bash_kill as exposure:deferred — they leave the resident tool list and activate on a tool_search hit, trimming standing prompt tokens for background-output tools that are rarely called up front.

  Standalone pi users: deferred tools activate via pi's built-in tool_search, which ships inactive — add `"+tool_search"` to `defaultTools` in `<agentDir>/settings.json` (the `+` prefix keeps the read/bash/edit/write defaults) before the tool is reachable; without it the tool stays invisible to the model.

## 0.8.2

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.19.0 → @zhushanwen/extension-protocol@0.20.0, @zhushanwen/pi-ext-guards@0.4.3 → @zhushanwen/pi-ext-guards@0.4.4)

## 0.8.1

### Patch Changes

- 32854b942: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.18.0 → @zhushanwen/extension-protocol@0.19.0)

## 0.8.0

### Minor Changes

- 802af968f: Background task completion is now detected via the child process `exit` event instead of a 2-second poll, so completion notices arrive immediately; nested sub-tool failures are no longer double-recorded in the tool error audit (requires pi 1.0.0).

## 0.7.2

### Patch Changes

- 0d36077d4: Internal adjustments to the enhanced bash tool plumbing (background-mode handoff and error-audit paths follow the consolidated composer surface).

## 0.7.1

### Patch Changes

- 8aa4b40e8: Source-only annotation pass: oe-exempt framework markers added to protocol contract type exports (ReconciledMarkerData / ModelCatalogEntry); no behavior change.

## 0.7.0

### Minor Changes

- 50f31a73c: Background bash tasks no longer go permanently silent when their completion notification fails to deliver (notify throw, session process exit with reaper-finalized tasks, message lost before session flush): the session-start maintenance chain now also redelivers — a strict-terminal task (excluding killed) with no delivery trace and no reconciled marker in the session entries is merged into a single steer message, followed by a synchronously written marker entry for same-activation idempotency, with an in-flight guard keyed by taskId closing the startup+resume double-dispatch window. Tasks terminated by a session teardown get an explicit "was terminated when the session went down (exit code unknown)" line pointing at bash_output instead of a fabricated success/failure verdict. Because switching away and back re-attaches the same pi process without re-emitting session_start, the maintenance chain gained a second trigger: the `__taiji_bg_reconcile__` internal command, fired by the taiji runtime on command refresh with a 60s per-session throttle. Notification copy builders now accept a structural task subset so the main and redelivery paths share one wording source.

## 0.6.2

### Patch Changes

- 43a50ae2e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.13.0 → @zhushanwen/extension-protocol@0.14.0, @zhushanwen/pi-llm-shared@0.9.0 → @zhushanwen/pi-llm-shared@0.10.0)

## 0.6.1

### Patch Changes

- 8285841af: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.12.0 → @zhushanwen/extension-protocol@0.13.0, @zhushanwen/pi-llm-shared@0.8.1 → @zhushanwen/pi-llm-shared@0.9.0, @zhushanwen/pi-pending-notifications@0.7.5 → @zhushanwen/pi-pending-notifications@0.7.6)

## 0.6.0

### Minor Changes

- a59739edb: Background bash completion notifications now carry structured `details`

  (taskId, command, full-duration durationMs, endReason natural|timeout,
  exitCode nullable) alongside the existing text content, so the host can
  render task results instead of parsing log lines. The text content itself is
  unchanged byte-for-byte, and old hosts that ignore `details` are unaffected.
  Tool guidance now tells agents that completion is auto-notified via steer and
  must not `bash sleep` or busy-wait while a background task runs.
