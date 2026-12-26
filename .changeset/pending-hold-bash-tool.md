---
"@zhushanwen/pi-base-tool-enhance": patch
---

bash: detached background tasks + pending-hold aware guidance

Adds the `detached` parameter to the bash tool (`background: true, detached: true`): the task starts without completion notification and without holding the agent round open — for servers/watchers whose completion nobody awaits; check progress with bash_output. Built-in force-background longrun patterns (dev servers, watch jobs, tail -f, ngrok — commands with no natural exit point) are now classified detached automatically; test-group and project/user patterns stay blocking. Blocking tasks register in the pending system as before (the pi engine's new round-harvest gate counts them); detached tasks skip the pending system entirely, so registry/bash_output/bash_kill management surfaces are unaffected.

sleep-poll rejection guidance is now host-aware: in subagent processes (TAIJI_AGENT_SUBAGENT=1) it explains that ending the turn keeps the round open until pending tasks finish (completion wake resumes it) and suggests collect_results for inline waiting; interactive sessions keep the existing wording.
