export default {
  sendFailed: 'Failed to send message: {msg}',
  // vid RPC gate rejection (session_vid_rejected): subagent/agentcall snapshot views are
  // read-only; action RPCs (edit-resend / revoke) are rejected by the vid gate — point the
  // user back to the main session view instead of a generic failure toast.
  vidViewReadonly: 'This view is a read-only snapshot; perform this action in the main session view',
  nextTurnSendFailed: 'Failed to send next turn: {msg}',
  // [fix-chat-flow-stuck C-4] Stop request hit the 65s backstop timeout: pi is likely hung
  // (abort RPC got no reply); the only convergence exit is sidebar "Force quit".
  abortTimedOut: 'Stop request timed out: the session may be unresponsive. Right-click it in the sidebar and choose "Force quit"',
  // C2 background /compact: acceptance receipt (info, command-echo register; same fact
  // description as the extension busy/completion notices)
  compactStarted: 'Background compaction started; keep chatting — a result notice will arrive when it finishes.',
  compactStartFailed: 'Failed to start background compaction: {msg}',
  bashFailed: 'Failed to run bash: {msg}',
  // [prune RV2-12] segments sidecar cap eviction (drop-oldest) visible diagnostic: the oldest
  // structured segments will no longer be backfilled after reopen (badges degrade to placeholder
  // text) — toast once per session on first eviction; later evictions in the same session only log
  segmentsSidecarEvicted: 'This session reached the local structured-message record limit; the oldest {count} were evicted. Older image / file badges will no longer be restored after reopening the session',
  // [U5 message revoke D8] revoke orchestration toasts (D8 spec table is the presentation SSOT;
  // keys map 1:1 to core useChat REVOKE_ERROR_TOAST_KEYS) + pending-cancel leg and RPC failures
  revokeFailed: 'Revoke failed: {msg}',
  revokeCancelFailed: 'Failed to cancel delivery: {msg}',
  revokeDeliveredRace: 'Message was just delivered — click revoke again',
  revokeRestoreContentMissing: 'Revoked, but the original text could not be restored',
  revokeBusy: 'Generating — stop the turn to revoke',
  revokeNoMapping: 'Message cannot be revoked. Try refreshing the conversation and retry.',
  revokeExtensionMissing: 'Revoke component not ready — restart the session',
  revokeNavFailed: 'Revoke incomplete — please retry',
  revokePiReclaimed: 'Session process was reclaimed and could not be restored — please retry',
  revokeWorkflowRunning: 'Background task running — finish or stop it before revoking',
  // [edit-resend] edit-and-resend failure toasts (mapping table = core useChat
  // EDIT_RESEND_ERROR_TOAST_KEYS, 1:1 with the revoke keys + content-blocked / cancel-race
  // keys added in the wave-1 fixes; copy says "edit", never "revoke" — the user-facing
  // action is editing). {msg} = reason segment (P-05-04 wave-1: runtime reply reason /
  // envelope message, falling back to the code name when absent)
  editResendBusy: 'Generating — stop the turn before editing and resending ({msg})',
  editResendNoMapping: 'Message cannot be edited and resent. Try refreshing the conversation and retry. ({msg})',
  editResendExtensionMissing: 'Edit-resend component not ready — restart the session ({msg})',
  editResendNavFailed: 'Edit and resend incomplete — please retry ({msg})',
  editResendPiReclaimed: 'Session process was reclaimed and could not be restored — please retry ({msg})',
  editResendWorkflowRunning: 'Background task running — finish or stop it before editing and resending ({msg})',
  // [edit-resend wave-1] content-blocked (P-04-01): edited text starting with "/" would be
  // executed as an internal command (tree rewind / forged audit anchors); runtime rejects it
  // before acceptance — copy tells the user to drop the leading slash
  editResendContentBlocked: 'Edited text cannot start with "/" (it would run as an internal command) — adjust it and retry ({msg})',
  // [edit-resend wave-1] P-07-1: cancel of the pending entry was refused (delivered mid-click /
  // not found / persist failed) → no truncate, no resend; retry routes to the tree-rewind path
  editResendCancelRace: 'Message state just changed — click edit and resend again ({msg})',

  // Receipt unreachable (disconnect / timeout): the command may have started — never say
  // "failed" (invites a re-run = double execution); recovery = check the conversation first.
  bashOutcomeUnknown: 'Bash command state unknown: it may have started. Check the conversation before running it again ({msg})',
  // `@` directive messages (U2b): empty-text guard + RPC failure (readable error, S8)
  subagentDirectiveEmpty: 'Directive message is empty, please type content for the subagent',
  subagentDirectiveFailed: 'Failed to send directive message: {msg}',
  // Extension command failure toast (pi1-disposition-chat-flow U2③ / D10③): command-source
  // errors only (useChat filters errorEvent === 'command'); {name} = command name without prefix
  extensionCommandFailed: 'Command failed: {name} — {msg}',
  providerNameRequired: 'Provider name is required',
  revealApiKeyUnavailable: 'Failed to read the saved API Key: no stored credential to reveal for this provider',
  oauthSwitchNeedsKey: 'Switching to API Key requires a new API Key (it replaces the OAuth credential on save)',
  duplicateHeaderKey: 'Duplicate header key detected, the last value will be used',
  modelNameRequired: 'Model name is required',
  modelAlreadyExists: 'Model "{name}" already exists',
  discoveredModels: 'Discovered {count} models, {merged}',
  newMerged: '{count} new merged',
  allExisted: 'All already existed',
  discoverFailed: 'Discovery failed',
  dirNotExist: 'Directory {dir} no longer exists, switched to home directory',
  // E7 (D10) cwd both-empty toast: explicit notice when landing falls back to home silently
  cwdFallbackToHome: 'No directory selected, created in home directory',
  imageMigratePartialFailed: '{count} image(s) failed to migrate (temp file may be cleaned), will try original path',
  loadFailed: 'Load failed',
  copyLabel: 'Copy',
  removeLabel: 'Remove',
  // skill chip tooltip (C5): injection behavior + size cap (50KB = injection budget cap)
  skillChipTitle: 'Injects the full skill text when sent (max 50KB)',
  yesterday: 'Yesterday',
  daysAgo: '{days} days ago',
  dateFormat: '{month}/{day}',
  // Thinking level labels (W2)
  thinkingLevel: {
    off: 'off',
    minimal: 'Minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'Very High',
    max: 'max',
    on: 'On',
    default: 'thinking',
  },
  // Thinking strategy presets (W2)
  thinkingStrategy: {
    allLevels: 'All Levels',
    onOff: 'On / Off',
    highMax: 'High / Max',
  },
}
