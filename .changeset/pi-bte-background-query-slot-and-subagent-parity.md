---
"@zhushanwen/pi-base-tool-enhance": minor
---

Background bash tasks get a process-level query slot and subagent parity:

- The extension assembly now mounts the active background task query slot from `@zhushanwen/extension-protocol`: consumers can list active (running/killing) tasks, list ended-but-never-collected tasks, and get a count of evicted unsettled tasks (the LRU can drop unread results, so an empty list no longer means "nothing pending"). The slot is read-only; the consuming structured-output delivery gate uses it to block premature workflow deliveries.
- Subagent processes now share the main process's background bash semantics: bash idle-to-background conversion no longer silently excludes subagent sessions (the D14 silent downgrade is retired).
- Secrets are redacted on every echo surface of background commands (command rows and output tails).
- Reliability fixes for the background pipeline: registry write failures are surfaced instead of swallowed, the idle-conversion marker moved out-of-band and its state file off the command's `$0`-derivable path, the wrap state directory is reclaimed at task termination, multi-line commands and output tails are flattened in protocol rows, and the stale-pidfile wording was corrected.
