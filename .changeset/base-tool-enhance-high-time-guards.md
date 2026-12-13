---
"@zhushanwen/pi-base-tool-enhance": minor
---

Bash tool guards against the recurring high-time task patterns.

- Force-background whitelist now matches commands with env prefixes (`TAIJI_X=1 npx vitest run`, `env -u K cmd`, quoted values), reads project-level patterns from `configs/base-tool-enhance.json` (found by walking up to the nearest `pnpm-workspace.yaml` / `.git`), and keeps explicit single-file test runs in the foreground while full suites, globs, `--coverage` and `--watch` still go to the background.
- A whitelisted command with a lossy output pipe (`| grep` / `| rg` / `| tail` / `| head` and no `tee` in the same pipeline) is refused with the one-step alternative instead of running with a log that only holds the filtered fragment.
- Foreground commands whose output is truncated by such a pipe keep a `<taskId>.log` holding the untruncated copy of the piped output, and the result names it, so a truncated result can be recovered by grepping the log instead of re-running the command; output discarded before the pipe is not captured — rerun without the pipe when the full output is needed. Stale task logs are reaped after 7 days on session start and before each new foreground log (never for logs referenced by a running task).
- A bare `sleep`, or a loop that only polls this session's own background task logs / `ps` / `jobs`, is refused while the session has waitable background work; the result tells the agent to end the turn and let the completion notification wake it. Readiness loops that probe other files or ports are not affected.
