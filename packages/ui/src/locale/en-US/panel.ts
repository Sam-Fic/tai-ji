export default {
  // Mode chip (u4 mode-visibility-chip; conversation read-only chip + hover popover)
  presetChip: {
    ariaLabel: 'Mode: {name}',
    replaceHint: 'Replaces prompt',
    lockNote: 'The mode is fixed when the session is created and cannot be changed here; edit the mode definition in Settings (applies on the next launch)',
    newSession: 'Start a new session to use another mode',
    toolSurface: 'Tools',
    extensionSurface: 'Extensions',
    promptSegments: 'Prompt parts',
    builtin: 'Built-in',
    deleted: 'Mode deleted ({id})',
    // F1 fallback disclosure (design `mode-system-composer-density` §7.5 E4):
    // the two states are strictly distinct — pending only forecasts, fell-back may claim "this time".
    deletedFallbackPending: 'Falls back to all-tools on restart',
    deletedFellBack: 'Started with all-tools this time',
    unknownSurface: '—',
    toolAll: 'All tools',
    toolNone: 'No tools',
    extAll: 'All extensions',
    extNone: 'No extensions',
    allowCount: '{count} allowed',
    denyCount: '{count} disabled',
    promptCount: '{count} part(s)',
  },
  // Mode declaration row (u5 mode-declaration-row; derived row at the top of the message stream, no new entry type)
  modeDeclaration: {
    label: 'Mode: {name}',
    toolChip: 'Tools · {surface}',
    promptChip: 'Prompt · {count} part(s)',
    deleted: 'Mode deleted ({id})',
    // F1 fallback disclosure (§7.5 E4): same wording axis as panel.presetChip (pending only forecasts).
    deletedFallbackPending: 'Falls back to all-tools on restart',
    deletedFellBack: 'Started with all-tools this time',
    newSession: 'New session',
  },
  header: {
    toggleSidebarExpand: 'Expand sidebar',
    toggleSidebarCollapse: 'Collapse sidebar',
    toggleSidebarAria: 'Toggle sidebar',
    // Sidebar toggle while the viewport forces the sidebar collapsed (window at or below the
    // narrow breakpoint, #79): hover tooltip and click hint. Clicking only records the expand
    // intent; the sidebar expands once the window is widened.
    sidebarNarrowTooltip: 'Window too narrow: sidebar is collapsed. Widen the window to expand it',
    sidebarNarrowHint: 'The sidebar is collapsed because the window is too narrow. Widen the window and it will expand automatically.',
    back: 'Back',
    forward: 'Forward',
    // Session JSONL filename button (PanelHeader, restored by user ruling 2026-10-14): click copies absolute disk path
    copySessionFile: 'Copy session file path',
    // Plugin header action buttons (HeaderActionsHost, E13 tri-state tooltip; plugin-header-action-modal-points AP-1)
    pluginActionExtensionNotLoaded: 'Required extension not loaded in this session',
    pluginActionRestoring: 'Session restoring, availability unknown',
    pluginActionTemporarilyUnavailable: 'Temporarily unavailable',
    // Scheduler quick card (SchedulerQuickCard, left-cluster popover pass 2026-10-19):
    schedulerPanelTitle: 'Scheduled tasks',
    schedulerQuickOpen: 'Open scheduled tasks panel',
  },
  composer: {
    send: 'Send',
    stop: 'Stop',
    // Stop-button title during compaction (send slot stop state + stopTarget='compacting'):
    // aborts the compaction run, distinct from 'Stop' (aborts the turn) — the button answers
    // "what can be aborted right now"
    stopCompacting: 'Stop compaction',
    queueSend: 'Queue to send',
    sending: 'Sending…',
    sendBusy: 'Session is busy, please wait before sending',
    sendEmptyHint: 'Type something before sending',
    sendHint: 'Type and send',
    steerHint: 'Add to current task with ⏎ · Queue for next turn with Alt+⏎ · Shift+⏎ newline…',
    // Cardification 2026-10-04: shortcut hints removed from placeholder — absolutely-positioned
    // pseudo-element overflows the min-height box when wrapped narrow; triggers stay discoverable via popovers
    inputHint: 'Describe what you want AI to do…',
    subagentInputHint: 'Message this subagent…',
    addContent: 'Add content (attachment / command)',
    attach: 'Attachment',
    image: 'Image',
    command: 'Command',
    forkHint: 'Fork from this reply to ask anything (⏎ fork & send, Esc to exit)',
    forkChip: 'Sends to a new branch · isolated from main line',
    forkSend: 'fork & send',
    forkExit: 'Exit fork mode',
    // Staging banner two-part copy (demo .mode-banner form: bold title + " · " + description).
    // [HISTORICAL] the former mode-chip single-key label (forkChip/handoffChip) and placeholder
    // swap (forkHint/handoffHint) presentation channels retired with the banner form
    forkBannerTitle: 'Fork new branch',
    // [chat-flow-consistency U9 / S5] fork-point truncation note: while the anchor message is
    // still streaming it is not persisted by pi yet, so the actual fork point falls back to the
    // last persisted message — phrased conditionally (inactive when the anchor is already done);
    // the user can wait or accept the truncation (non-blocking)
    forkBannerDesc: 'Your input will go to a new branch, isolated from the main line; if the selected message is still streaming, the fork point will be the latest completed message before it',
    handoffHint: 'Enter text to send as the first message in the new session (optional)… (⏎ handoff & send, Esc to exit)',
    handoffChip: 'Hand off to new session · your input goes to the new session',
    handoffSend: 'Hand off & send to new session',
    handoffExit: 'Exit handoff mode',
    handoffBannerTitle: 'Handoff',
    handoffBannerDesc: 'On send, a session summary is generated and handed off to a new session to continue',
    // Handoff entry/send guard toast (handoff-mode.ts enterGuard/beforeSend: blocked while the
    // source session is streaming). [HISTORICAL] key referenced since the D8 generalization but
    // missing from both locales (toast showed the bare key); added in the same batch
    handoffBusy: 'Session is busy, handoff is unavailable right now',
    bashPlaceholder: 'Run bash command… (!! prefix excludes from context)',
    // Composer shortcut action table copy feedback (composer-pi-shortcuts decision 4 / §3.5)
    copyLastReply: 'Copied last reply',
    copyLastReplyFailed: 'Copy failed',
    // ✎ queue entry edit (chat-flow-consistency D6): anchor-judgement feedback + edit-reply
    // four-value toasts (Q3 uniform handling: content always goes out as a new message, only the toast differs)
    queueEditConflict: 'Already editing another message — abandon that edit first',
    queueEditGone: 'Original message is no longer in the queue',
    queueEditPeekFailed: 'Failed to fetch original text: {msg}',
    queueEditDelivered: 'Original message was delivered; your edit was sent as a new message',
    queueEditCancelled: 'Original message was cancelled; your edit was sent as a new message',
    queueEditNotFound: 'Original message is gone; your edit was sent as a new message',
    queueEditUnconfirmed: 'Delivery status of the original message unconfirmed; your edit was sent as a new message',
    queueEditBusy: 'Original message is being delivered — retry later; your edit was sent as a new message',
  },
  message: {
    copy: 'Copy',
    working: 'Working…',
    worked: 'Worked',
    inProgress: '(in progress)',
    expandReasoning: 'Expand reasoning',
    collapseReasoning: 'Collapse reasoning',
    expand: 'Expand',
    collapse: 'Collapse',
    // [system-notice-rendering-upgrade U3] scroll-box info bar + expand button (consumed by
    // BlockScrollBox, U7): line range carries the unit word ('{from}–{to} of {total} lines');
    // the expand state gets a dedicated "Expand all" (the bare expand key lacks "all" semantics;
    // the collapsed state reuses collapse, no new key)
    blockScrollLines: '{from}–{to} of {total} lines',
    blockScrollExpandAll: 'Expand all',
    // Process-block (third family) header prefixes and detail-bar stats
    thinkingBlock: 'Thinking',
    // N6 thinking-row duration (ui-optimize-unified decision 8): tail slot "Lasted Ns", mono
    // dim; duration derived from ThinkingBlock.startTime/endTime diff (segment not rendered
    // when either value is missing)
    thinkingDuration: 'Lasted {duration}',
    subagent: 'Subagent',
    metaLines: '{n} lines',
    metaChars: '{n} chars',
    metaCharsK: '{n}K chars',
    imagePlaceholder: 'Image cache full',
    imagePlaceholderDetail: 'This session image cache reached its limit (64MB). Existing images stay visible; new images show a placeholder',
    imageUnavailable: 'Image unavailable',
    forkAsk: 'Fork to ask (ask in a new branch, isolated from main line)',
    forkFailed: 'Fork to background failed: {error}',
    handoffAsk: 'Hand off with note (your text becomes the first message in the new session)',
    handoffFailed: 'Handoff failed: {error}',
    handoffAbortFailed: 'Abort handoff failed: {error}. Handoff is still running.',
    editReplace: 'Edit (replace and resend)',
    // [U5 message revoke D6 / D2 side ruling] revoke button tooltips (default + generating-disabled)
    revoke: 'Revoke (back to before sending, text restored to draft)',
    revokeGenerating: 'Generating — stop the turn to revoke',
    editAfterReplace: 'Edit then replace and resend',
    cancel: 'Cancel',
    viewCommandDoc: 'View command docs',
    compressing: 'Compacting',
    autoCompressing: 'Auto-compacting context…',
    // [system-notice-rendering-upgrade U3] compacting "N queued" chip (consumed by ActivityStrip, D4;
    // long sub-copy becomes a chip, count semantics unchanged)
    compactingQueueChip: '{count} queued',
    // [u4d-truncated-ui] History budget truncated top bar (loadMore superseded by loadEarlier)
    loadedRecentTurns: 'Loaded recent {count} turns',
    loadEarlier: 'Load earlier',
    // [2026-10-15 pill redesign] paging progress copy: says what is happening better than
    // common.loading (pill loading state; auto-continue and manual click share it)
    loadingMore: 'Loading earlier…',
    // [u8-pi-respawn] pi crash respawn notice bar (D7 / T4)
    respawnPending: 'Session engine exited unexpectedly — auto-recovering… You can keep typing; messages are delivered once recovery completes',
    respawnRestored: 'Session engine recovered from a crash. The interrupted turn was not preserved; background tasks and subagents that were running have been terminated and will not resume automatically. You can continue sending messages.',
    respawnFailed: 'Engine recovery failed — retry or create a new session',
    respawnFailedHint: 'Automatic recovery failed repeatedly',
    respawnRetry: 'Retry recovery',
    respawnRetryFailed: 'Recovery failed — try again later or create a new session',
    dispatching: 'Thinking…',
    waitingResponse: 'Waiting for response',
    railInProgress: 'in progress…',
    // [RD-2#1 render error boundary] per-item failure placeholder row + retry; global render error toast
    itemRenderFailed: 'This item failed to render',
    itemRenderRetry: 'Retry',
    renderErrorToast: 'A rendering error occurred and has been logged',
    // [chat-flow-consistency defects 3/7] liveOnly notice row copy (core key injection, wired via
    // effects/notice-text.ts configureChatNoticeText)
    chatNotice: {
      stoppedBeforeStart: 'Stopped: the reply had not started',
      truncatedMaxTokens: 'Reply was truncated at the length limit',
      truncatedContentFilter: 'Reply was terminated by content filtering',
    },
    // [RD-3#7] toast in-flight overflow collapse summary (UI consumer of droppedCount)
    toastDropped: '{count} more notification(s) hidden',
    toastDroppedDismiss: 'Dismiss collapsed-notification notice',
    startConversation: 'Start a conversation, or select a session from the left',
    scrollToBottom: 'Back to latest',
    // [system-notice-rendering-upgrade U3] compaction row splits in two (D3): main copy keeps the
    // phrase, tokens move out to the right-pinned mono meta (compactedTokens drops parentheses)
    compacted: 'Context compacted',
    compactedTokens: '{tokens} tokens',
    // [chat-flow-consistency U9 / S6] compaction summary hover-detail title (SystemNotice
    // compaction branch; body = AI-generated context summary, with a copy button)
    compactionSummaryLabel: 'Compaction summary',
    // [chat-flow-consistency U9 / S2] handoff turn presentation: the fixed handoff prompt
    // (content === HANDOFF_PROMPT_TEMPLATE) collapses into the system line below, original
    // text in the hover detail; the following assistant turn gets the TurnMeta tag
    handoffInstruction: 'Handoff instruction (internal)',
    handoffInstructionLabel: 'Instruction text',
    handoffDocTag: 'Handoff document',
    branchCreated: 'Branch created (from {from})',
    branchCreatedNoFrom: 'Branch created',
    // [chat-flow-v2 G8] model switch row phrase (SystemNotice modelSwitch branch); previous →
    // next model ids go to the right-pinned mono meta (technical tokens stay out of copy keys)
    modelSwitchRow: 'Model switched',
    thinkCount: 'Think ×{count}',
    toolCount: 'Tool ×{count}',
    // [u3 remove-turn-progress-bar] TurnMeta generated tokens (TurnMeta.vue, design §2.1/§2.4;
    // 2026-09 token 口径: sum of reported output tokens over all LLM calls in the turn, no estimation)
    generatedTokens: 'Generated {tokens} tokens',
    traceFailed: '{count} failed',
    // Process card head count (chat-flow-v2): step count; the failure clause reuses traceFailed
    // — same failure-count domain. Tool type names: shown by the live activity chip for tools
    // that are in the type table.
    runGroupSteps: '{count} steps',
    runGroupExplore: 'Explore',
    runGroupEdit: 'Edits',
    runGroupExec: 'Commands',
    // [process-aggregate] process card copy: head label / running word (shared by the hover card
    // and the thinking row) / row-level failure tag /
    // hover-card done word. The failure-count clause reuses traceFailed and the thinking word
    // reuses thinkingBlock (same semantic domains, no second key set) — no retry-tag key:
    // terminal-state ③ ruled retry tags unrendered (no structural signal), zero key demand.
    aggProcessLabel: 'Process',
    // Mobile-density aggregate head label (mobile-ui-next §9.2.3 / prototype .process-head
    // "this round · N steps"): desktop keeps 'Process' untouched — desktop DOM bytes are a
    // frozen red line (chat-density snapshot), so the mobile variant gets its own key.
    aggProcessLabelMobile: 'Process this round',
    aggGroupRunning: 'running',
    aggRowFailed: 'failed',
    // [auto-retry-aggregate plan A] auto-retry row family: head neutral badge (N retries) /
    // live retrying warn chip (palette same as panel.retryIndicator.retrying; separate keys
    // because the groups differ) / expanded retry-row phrase and status word / hover detail
    // title. retryOmitted mid-failures no longer render as red text blocks; the full error
    // text lives in the retry-row hover card.
    aggRetryBadge: '{count} retries',
    aggRetryOngoing: 'Retrying',
    aggRetryRowLabel: 'Auto retry',
    aggRetryRowRecovered: 'Recovered',
    aggRetryDetailTitle: 'Failed retry attempt details',
    // [chat-log perf-batch P4] char-count suffix for the streaming thinking progress chip
    thinkingProgressChars: 'chars',
    streamingFenceTruncated: '{n} earlier lines arrived; full block shows when complete',
    // No detail host (MF-12): the mobile shell has no right drawer — hover hint shown while
    // the process-card member row is in its explicit disabled state
    aggToolRowNoDetail: 'No details on mobile',
    procTapeEarlier: '{count} earlier',
    procTapeBelow: '{count} below',
    procTapeToTop: 'Back to top',
    // Process card head count (chat-flow-v2): thinking count
    procThinkCount: 'Thinking {count}',
    // Process card activity chip: type word while the last step has finished and the turn
    // is still waiting for the model
    procChipThinking: 'Thinking…',
    aggStatusDone: 'done',
    // [process-aggregate] tool detail drawer (u-detail-drawer assembly): drawer title (shared
    // by the shell fallback and the tool-name suffix) / running note / params & output section
    // headings. Status words reuse the three keys above
    // (aggGroupRunning/aggRowFailed/aggStatusDone), no second status word set.
    aggDetailTitle: 'Details',
    aggDetailStillRunning: 'Still running',
    aggDetailParams: 'Parameters',
    aggDetailOutput: 'Output',
    aggDetailMatches: 'Matches',
    aggDetailDiff: 'Diff',
    aggDetailContent: 'Content',
    aggDetailResult: 'Result',
    aggDetailRendered: 'Rendered',
    aggDetailSource: 'Source',
    aggDetailLines: '{count} lines',
    aggDetailPrev: 'Previous step',
    aggDetailNext: 'Next step',
    aggDetailMissing: 'Tool call not found',
    aggDetailMissingHint: 'The session was reloaded or the step is no longer in the current message; click it again in the process card',
    // [tool-detail-rich] tool detail rich-render labels (renderer ToolDetailRenderer)
    toolDetailNewFile: 'New file',
    toolDetailGitDiff: 'vs git HEAD',
    toolDetailDiffLoading: 'Loading diff…',
    bashCancelled: 'cancelled',
    bashTimeout: 'timeout',
    bashOutputTruncated: 'Output truncated',
    bashNoOutput: '(no output)',
    bashNoContext: 'no context',
    bashCancel: 'Cancel',
    bashUnknownCommand: '(unknown command)',
    // [notice-family-phrase-detail 2026-09-18 option A] background-bash row phrase-first: body
    // keeps only the terminal phrase (finished/failed/timed out); the raw command moves into the
    // hover detail (HoverCard, read-only + copy); the "background" chip is retired with its
    // semantics absorbed into the phrase (bashBackgroundChip key deleted). bashCancelled/bashTimeout
    // are still consumed by BashOutputBlock
    bashFinished: 'Background command finished',
    bashFinishedFailed: 'Background command failed',
    bashTimedOut: 'Background command timed out',
    // [notice-family-phrase-detail] hover-detail panel titles (shared by SystemNotice rows + ActivityStrip bash row)
    bashCommandLabel: 'Command',
    noticeDetailLabel: 'Full notice',
    // [card-09-2] Cross-session agent text (send_to_session): the phrase carries only a
    // bounded source label; the full original text (message.content, same as the LLM
    // context) goes into the hover detail instead of collapsing the divider lines.
    crossSessionSend: 'Agent message from session {source}',
    crossSessionSendDetailLabel: 'Message text',
    // [system-notice-polish 2026-11-29] smart-context user rows (structured details → ui assembly):
    // bounded phrase body, mono meta for numbers, details in the hover card. Why in ui: the
    // extension only ships facts (tokens/percent/tier/firedAt/reason) and phrases need i18n —
    // two copy sources would drift.
    smartContextThreshold: 'Context nearing the limit',
    smartContextThresholdLabel: 'Usage and advice',
    smartContextUsage: 'At trigger time: {usage} used ({percent})',
    smartContextTierOrdinal: 'Crossed tier {ordinals} of {total} · threshold {thresholds}',
    smartContextFiredAt: 'Fired {time}',
    smartContextCompactionFailed: 'Compaction did not finish',
    smartContextCompactionPaused: 'Compaction did not finish; auto-compaction paused',
    smartContextHalted: 'Paused',
    smartContextFailureLabel: 'Cause and recovery',
    smartContextCompactionBusy: 'Compaction in progress',
    smartContextCompactionNotStarted: 'Compaction did not start',
    // Neutral phrase for sources outside the four user rows (S-3: agent injection / result
    // receipt / persist signal / third-party sources are not guessed — just report that
    // this is a context notice)
    smartContextGeneric: 'Context notice',
    // [system-notice-rendering-upgrade U3] boundary row splits into main/sub copies (D5, consumed by
    // U6): count main copy + "resumed" sub copy. No leading dot in the value — the separator is
    // rendered conditionally by the consumer (design D5: "no leading dot when there is no main copy")
    turnTriggerBgNotifySummary: '{count} background task(s) completed',
    turnTriggerBgNotifyContinued: 'resumed',
    // [system-notice-rendering-upgrade U6] boundary-row failure clause (D5 "· M failed", consumed by
    // Turn.vue): dedicated key, not reusing traceFailed ("{count} failed" belongs to the
    // aggregate-block failure-count phrasing — different semantic domain)
    turnTriggerBgNotifyFailed: '{count} failed',
    // [bg-notice-fold] settled-turn folded label: segmented by
    // type (occurrence order deduped, "·" joined; elapsed stays as the single trailing number).
    // Managed session is the fourth member — its wording awaits user ruling (spec §6); the
    // fold-into-meta demo proposal lands for now
    noticeFoldedBash: 'Handled background tasks',
    noticeFoldedSubagent: 'Handled Subagent',
    noticeFoldedWorkflow: 'Handled Workflow',
    noticeFoldedManagedSession: 'Handled managed sessions',
    noticeFoldedQuotaWatch: 'Handled quota watches',
    noticeFoldedSubagentGroup: 'Handled subagent groups',
    // Folded-row failure tag (warn pill, scannable without expanding)
    noticeFoldFailedTag: '{count} failed',
    // Type words (explanation-card header / expanded detail-row type column)
    noticeTypeBash: 'Background task',
    noticeTypeSubagent: 'Subagent',
    noticeTypeWorkflow: 'Workflow',
    noticeTypeManagedSession: 'Managed session',
    noticeTypeQuotaWatch: 'Quota watch',
    noticeTypeSubagentGroup: 'Subagent group',
    // Explanation-card description (§3.5: one-line meaning + per-type tally)
    noticeTypeDescBash: 'Background command: a shell command started in the background before your confirmation; it arrives as a notification when done and folds into this summary when the round settles.',
    noticeTypeDescSubagent: 'Background subagent: an independently running subagent task that reports its result when finished.',
    noticeTypeDescWorkflow: 'Background workflow: a multi-step orchestrated run that reports its overall result when finished.',
    noticeTypeDescManagedSession: 'Managed sub-session: a sub-session supervised by the main session whose terminal state arrives as a notification.',
    noticeTypeDescQuotaWatch: 'Quota watch: a background watch waiting for a provider quota window to renew; it arrives as a notification when the wait ends or fails.',
    noticeTypeDescSubagentGroup: 'Subagent group delivery: all group members settled, results merged into an artifact file; the notification carries the file pointer and a per-member index.',
    // Explanation-card per-type tally (failure K appended only when K > 0)
    noticeTypeSummaryOk: '{total} total · {ok} succeeded',
    noticeTypeSummaryFail: '{failed} failed',
    // Expanded detail-row status words (bash uses literal "exit N"; timeout and non-bash types use words)
    noticeStatusSuccess: 'success',
    noticeStatusFailed: 'failed',
    noticeStatusNeutral: 'cancelled',
    noticeStatusTimeout: 'timeout',
    // [W4 turn-attribution] executing-bash transient row prefix (MessageStream.vue → ActivityStrip row)
    executingBash: 'Running',
    // [notice-family-phrase-detail 2026-09-18 option A] executing-bash row elapsed meta — keeps an
    // in-row observation of the run after the command moved to the hover detail
    executingBashElapsed: '{elapsed} elapsed',
    // ── Speech reading (ai-voice-tts; key consumers = useTtsPlayer + TurnSummary button states) ──
    // Toast wording mirrors design §5.4 failure table; four title keys = speak button state machine (design §5.1).
    speakTitle: 'Read aloud',
    speakCancel: 'Cancel',
    speakStop: 'Stop',
    speakStreaming: 'Reply is still generating',
    speakEmpty: 'No readable text',
    speakTooLong: 'Text too long ({count} chars), reading not supported yet',
    speakNotConfigured: 'Speech service not configured',
    speakAuthFailed: 'Speech service authentication failed',
    speakQuotaExceeded: 'Speech synthesis quota exhausted',
    speakVendorError: 'Speech synthesis failed: {detail}',
    speakNetworkError: 'Speech synthesis request failed: network error',
    speakFailed: 'Reading failed, please retry later',
  },
  git: {
    commit: 'Commit',
    commitPlaceholder: 'Commit message…',
    refresh: 'Refresh',
    stageAll: 'Stage all changes',
    unstageAll: 'Unstage all',
    commitStaged: 'Commit staged',
    conflictBlock: 'Conflicts exist, resolve before committing',
    viewDiff: 'View diff for {path}',
    stage: 'Stage',
    unstage: 'Unstage',
    pillClean: 'Clean',
    pillStaged: 'Staged',
    pillDirty: 'Dirty',
    pillConflict: 'Conflict',
    stagedTag: 'Staged',
    emptyClean: 'Working tree clean — new changes will appear here',
    commitMessageRequired: 'Enter a commit message',
    commitSuccess: 'Committed {count} files',
    commitSuccessWithHash: 'Committed {count} files · {hash}',
    branches: 'Branches',
    currentBranch: 'Current',
    unavailableTitle: 'Git unavailable, repository status cannot be read',
  },
  quotaFloat: {
    // Conversation-left plan quota float (plan-quota-float): window usage for every quota.enabled provider
    // (windows with pct=null are hidden entirely)
    title: 'Plan quotas',
    current: 'Current',
    expand: 'Expand plan panel',
    collapse: 'Collapse plan panel',
    usedPct: 'Used {pct}%',
    fetchFailed: 'Failed to query quota',
  },
  context: {
    // Metrics aggregate entry (W3a single-icon button; resident at all fit levels since ui-optimize decision 6; hover opens the capacity/TTFT/speed/cache four-card aggregate page) title
    metricsAggregateTitle: 'Metrics',
    capacity: 'Context capacity',
    used: 'Used',
    total: 'Total',
    usageRate: 'Usage rate',
    cacheHit: 'Cache hit',
    unknown: 'Unknown',
    noCodingPlan: 'No Coding Plan',
    configureCodingPlan: 'Configure',
    // coding-plan quota query (ContextCapacityCard + useQuotaDisplay)
    quotaQuerying: 'Querying…',
    noQuotaData: 'No quota data',
    noCodingPlanData: 'No Coding Plan data',
    refresh: 'Refresh',
    refreshing: '…',
    queryFailed: 'Query failed: {error}',
    // quota failure reason short messages (A2-4, quotaFailReasonText mapping; recovery guidance lives in settings.providerEdit)
    quotaFailUnauthorized: 'credential may have expired',
    quotaFailNetwork: 'network error or service unavailable',
    quotaFailNoSubscription: 'no active subscription detected',
    quotaFailParse: 'failed to parse quota response',
    quotaFailNotConfigured: 'no Workspace configured — set it in Settings and retry',
    quotaFailNoCredential: 'no usable credential found — check the quota query configuration in Settings',
    // 2026-10-18: cookie paste format invalid (no name=value pairs) — distinct from an expired session;
    // the fix is re-copying from the right place, not signing in again.
    quotaFailCookieInvalidFormat: 'invalid Cookie format (no name=value pairs found) — open DevTools → Network, pick a request and copy its Cookie header value',
    // RT-7#7: credential file read failed (IO/lock error, not "no credential") — check files, don't re-enter keys
    quotaFailCredentialUnavailable: 'failed to read credential file — check disk and file permissions, then retry',
    // RT-7#4: unsupported credential form (! command prefix / undefined env reference)
    quotaFailCredentialUnsupported: 'unsupported credential form — use a plain API Key instead',
    window5h: '5h',
    windowWeek: 'This week',
    windowMonth: 'This month',
    timeAgoNow: 'Just updated',
    timeAgoMinutes: '{n} min ago',
    timeAgoHours: '{n} hr ago',
    timeAgoDays: '{n} days ago',
    resetRemainingDays: '{d}d {h}h left',
    resetRemainingHours: '{h}h {m}m left',
    resetRemainingMinutes: '{m}m left',
    resetRemainingSoon: '<1m',
    resetEmpty: '--',
    // composer-gen-stats dual triggers (D5)
    genStatsSpeedTitle: 'Token speed',
    genStatsCacheTitle: 'Cache hit rate',
    genStatsCurrent: 'Last turn',
    // hover note for the "Last turn" label (C4): current has no window filter and is session-scoped (this session's most recent request)
    genStatsCurrentNote: "From this session's most recent request",
    genStatsCurrentReq: 'Last request',
    genStatsDayShort: 'Today weighted (this model)',
    // Distribution matrix (2026-10-24 user decision): 5 statistical columns × 3 window rows.
    // Column header states the stat once, row header states the window once — an order of
    // magnitude more information than "one single value per window row" at the same size.
    genStatsColAvg: 'Avg',
    genStatsColP50: 'P50',
    genStatsColP99: 'P99',
    genStatsColP99Note: 'Nearest-rank percentile: with fewer than 100 samples P99 equals the max (no interpolation — reported as-is)',
    genStatsColMax: 'Max',
    genStatsColMin: 'Min',
    genStatsWindowDay: 'Today',
    genStatsWindowD7: '7d',
    genStatsWindowD30: '30d',
    genStatsSpeedNote: '"Last turn" is this session\'s most recent request; day/7d/30d aggregate across all sessions on this model as a five-statistic distribution of per-request speed (equal-weighted average, not duration-weighted); based on single LLM request duration, excluding tool execution time',
    genStatsCacheNote: '"Last turn" is this session\'s most recent request; "Today weighted" aggregates across all sessions on this model; cacheRead ÷ (input + cacheRead + cacheWrite); shows "—" when the model does not support caching',
    // Miss attribution (2026-09-19 D-A): expected 0% causes — all non-fault, rendered in neutral tone
    genStatsCacheMissColdStart: 'First request',
    genStatsCacheMissIdle: 'Idle expiry',
    genStatsCacheMissCompaction: 'Rebuilt',
    genStatsCacheMissColdStartNote: 'First request in this session — cache not established yet (expected miss)',
    genStatsCacheMissIdleNote: '{duration} idle since the last request — the provider cache expired (expected miss)',
    genStatsCacheMissCompactionNote: 'Prefix rebuilt after context compaction — this request must miss (expected)',
    // [RD-2#6] idle-expiry without idleMs: unknown duration must not masquerade as a measured value (null=no data/0=real value, D4)
    genStatsCacheMissIdleNoteUnknownDuration: 'Idle for an unknown duration since the last request — the provider cache expired (expected miss)',
    // [RD-2#7] runtime-ahead-of-renderer protocol drift (unknown reason) — generic fallback copy (default branch + warn)
    genStatsCacheMissUnknown: 'Cache miss',
    genStatsNoData: 'No data yet',
    // composer-genstats-ttft TTFT card (U4). [HISTORICAL] The dedicated genStatsTtftDay/D7/D30
    // row labels ("Today p50 (this model)") were retired with the distribution matrix (2026-10-24):
    // window names now use the shared genStatsWindowDay/D7/D30 keys and statistic names the shared
    // genStatsCol* keys, so the two sides no longer need their own label keys
    genStatsTtftTitle: 'First token latency (TTFT)',
    genStatsTtftNote: '"Last turn" is this session\'s most recent request; day/7d/30d aggregate across all sessions on this model as a five-statistic distribution of per-request latency; P50 is the typical experience, P99/max are the tail (on a heavy-tailed distribution these diverge sharply); latency from request dispatch to the first output token, based on single LLM requests, excluding tool execution time',
  },
  sideDrawer: {
    title: 'Side drawer',
    close: 'Close',
    noTerminal: 'No terminal output',
    terminalHint: 'Real-time output appears after extension pushes terminal widget',
    noBrowser: 'No browser preview',
    browserHint: 'Preview appears after extension pushes browser widget',
    noGit: 'Current directory is not a git repository',
    gitHint: 'Open a session in a git repository to view status and stage/commit',
    noDoc: 'No command selected',
    docHint: 'Click a command chip in user bubble to view command/skill docs',
    noFileSelected: 'No file selected',
    detailHint: 'Click a file in the sidebar file tree to preview content',
    tabTerminal: 'Terminal',
    tabBrowser: 'Browser',
    tabGit: 'Git',
    tabFiles: 'Files',
    tabSubagent: 'Subagent',
    noSubagent: 'No subagent selected',
    subagentHint: 'Click a subagent block in chat to view details',
    subagentReadonly: 'Read-only · subagent is a background task, no input area',
    subagentCoarseHint: '{engine} engine: running (this engine does not support live streaming; the full conversation will be available after completion)',
    subagentNoOutcome: '(no outcome recorded)',
    subagentStopReason: 'Why the last round stopped (display only)',
    subagentLoadFailed: 'Load failed',
    subagentRetry: 'Retry',
    unreadMessages: '{count} new messages while drawer was open',
    // Background commands tab (background-task-sidebar-view D5: drawer bashTask detail).
    // Term ruling (design §1): user-visible naming is "background commands", distinct from
    // subagent "background tasks".
    // Entry hint (rewritten 2026-09-16): after entry-point consolidation the list surface is
    // the composer task tray's "Background commands" panel (the former sidebar L2 list is
    // retired; design composer-task-tray.md D10/D11).
    tabBashTask: 'Background commands',
    noBashTask: 'No background command selected',
    bashTaskHint: 'Open the "Background commands" panel in the composer task tray and click a task to view details',
    bashTaskStatusRunning: 'Running',
    bashTaskStatusEnded: 'Finished',
    bashTaskCommandTitle: 'Command',
    bashTaskOutputTitle: 'Output',
    bashTaskKVProcess: 'Process',
    bashTaskKVStarted: 'Started at',
    bashTaskKVDuration: 'Duration',
    bashTaskKVExit: 'Exit code',
    bashTaskKVReason: 'Termination reason',
    bashTaskKVOutput: 'Output',
    bashTaskOutputTailOnly: 'Tail only',
    bashTaskOutputFull: 'Full',
    // subagent-model-switch §7.1（U1）：subagent / workflow run 执行模型切换。
    subagentOverrideBadge: 'user override',
    subagentModelSwitchTitle: 'Switch execution model of this subagent (recorded when no live process; applies next run)',
    subagentModelActual: 'Actual model in use: {model}',
    // Two nested levels (leaf keys = SubagentModelSource value domain): the consumer
    // useSubagentModel.ts assembles `panel.sideDrawer.subagentModelSource[Title].${source}`,
    // which cannot resolve against a flat-key shape
    subagentModelSource: {
      explicit: 'dispatched',
      frontmatter: 'agent-declared',
      preference: 'preference',
      default: 'engine default',
    },
    subagentModelSourceTitle: {
      explicit: 'Model explicitly specified at dispatch (task parameter)',
      frontmatter: 'Model from agent .md frontmatter declaration',
      preference: 'Not explicitly specified — filled from settings preference (per-engine default model)',
      default: 'No model specified — resolved by the engine default',
    },
    modelSwitchFailed: 'Model switch failed: {msg}',
    bashTaskExitCode: 'exit {code}',
    // reason five states (D6-en: killed = stopped from UI via intent read-back; process-exit =
    // owner pi process exited)
    bashTaskReasonNatural: 'Exited naturally',
    bashTaskReasonTimeout: 'Timed out',
    bashTaskReasonKilled: 'Terminated manually',
    bashTaskReasonProcessExit: 'Process exited',
    bashTaskReasonOrphaned: 'Orphan reclaimed',
    bashTaskOutputUnavailable: 'Output unavailable (file was cleaned up)',
    bashTaskOutputEmpty: 'No output yet',
    // D5: truncated reply consumed — output exceeds the byte window (default 32KB)
    bashTaskOutputTruncated: 'Output exceeds 32KB, only the tail is shown',
    bashTaskCopyCommand: 'Copy command',
    bashTaskCopyOutputFile: 'Copy output file path',
    bashTaskCopied: 'Copied',
    bashTaskKill: 'Terminate task',
    bashTaskKillConfirm: 'Confirm terminate',
    bashTaskFootFollow: 'Output follows file tail',
    bashTaskFootConfirmHint: 'Click again to confirm terminating this background command',
    bashTaskFootEnded: 'Task finished · {reason}',
    bashTaskKilledToast: 'Background command terminated',
    // kill result branch ④⑤ toasts (design §3.1 failure paths)
    bashTaskAlreadyExited: 'Task already finished',
    bashTaskIdentityUnverifiable: 'Cannot verify process identity — termination refused (safety first)',
    bashTaskWriteFailed: 'Operation did not take effect (failed to write data); please retry',
    // Transport failure (WS drop/timeout, not a D6 matrix reply): command not delivered — never silent (C-proc-21)
    bashTaskKillNotDelivered: 'Terminate command not delivered (connection lost); retry once reconnected',
    // trace tab (session-trace top-level tab: detail page of the selected trace entry;
    // empty-state fallback when nothing is selected)
    tabTrace: 'Trace',
    noTraceEntry: 'No entry selected',
    traceHint: 'Switch to the Trace view and click an entry to inspect it',
    tabToolCall: 'Tool call',
    noToolCall: 'No tool call selected',
    toolCallHint: 'Click a step in the process card of the chat stream to inspect it',
  },
  browserPane: {
    overlayTitle: 'Browser',
    overlayClose: 'Close',
    createFailed: 'Failed to open embedded browser',
    back: 'Back',
    forward: 'Forward',
    reload: 'Reload',
    openExternal: 'Open in system browser',
    loadFailed: 'Failed to load page',
    retry: 'Retry',
    empty: 'Click a link in the conversation to open',
    urlPlaceholder: 'Enter URL or search',
    copyUrl: 'Copy URL',
    loginRequired: 'This page may require login',
    loginHint: 'The embedded browser cannot keep you logged in. Open in system browser.',
    guideHint: 'Links now open here, without leaving the app',
  },
  terminal: {
    sendToAI: 'Send to AI',
    writeRpcFailed: 'Failed to send terminal command: {error}',
    writeFailed: 'Terminal input may be lost: {message}',
    queueDropped: 'Terminal write queue is full; dropped {count} oldest commands',
    // RD-5#2: inline error bar for a failed PTY spawn (mirrors FileView error state)
    spawnFailed: 'Failed to start terminal: {error}',
    retry: 'Retry',
    // dmg-r1-4: kill RPC channel-class failure (non unknown_terminal_id) — PTY still running, user-visible feedback
    closeFailed: 'Failed to close terminal {message}; the instance is still running',
    toggle: 'Toggle terminal',
    // terminal-multi-instance §3.1: instance switch bar (TerminalInstanceBar, single-row head)
    instanceName: 'Terminal {seq}',
    instanceCreate: 'New terminal',
    instanceClose: 'Close terminal',
    instanceCloseDisabled: 'Cannot close the last instance',
    instanceEmpty: 'No terminal instances',
    collapse: 'Collapse terminal area',
  },
  mermaid: {
    rendering: 'Rendering diagram…',
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    fitWindow: 'Fit to window',
    originalSize: 'Original size',
    renderFailed: 'Diagram render failed',
    viewSource: 'View source',
    copySource: 'Copy source',
    clickToZoom: 'Click to zoom',
    close: 'Close',
    fullscreenTitle: 'Mermaid diagram fullscreen',
    fullscreenDesc: 'Use zoom controls to view Mermaid diagram details.',
 
  },
  // html-preview fence inline preview container (chat-html-support §6.3 D3, v16 form change; degrade reason codes map one-to-one)
  artifact: {
    comments: 'Comments',
    empty: 'No artifacts',
    emptyHint: 'Waiting for an agent to register or write artifacts',
    loading: 'Loading artifact…',
    renderFailed: 'Render failed: {reason}',
    unavailable: 'Artifact unavailable',
    noRenderer: 'No renderer: kind={kind}',
    bridgeUnnegotiated: 'Not negotiated yet',
    autoRefreshFailed: 'Auto-refresh failed — refresh manually',
    refresh: 'Refresh',
    commentMode: 'Comment mode',
    commentModeUnavailable: 'Unavailable until the artifact bridge negotiates',
    pickFailed: 'Element pick failed ({reason}); comment mode exited',
    sendToAgent: 'Send to agent',
    switchArtifact: 'Switch artifact',
    draftPlaceholder: 'Write a comment…',
    submit: 'Submit',
    cancel: 'Cancel',
    noComments: 'No comments',
    agentNoResponse: 'Agent did not respond',
    orphanGroup: 'Orphan comments',
    orphanUnknown: 'Unknown state',
    openBench: 'Open review bench',
    deliveryReason: 'Reason: {reason}',
    executeError: 'Comment action failed ({code}): {recover}',
    badge: {
      pending_send: 'Pending send',
      resolved: 'Resolved',
      needs_review: 'Needs review',
      delivering: 'Delivering',
      awaiting_response: 'Awaiting response',
      delivery_rejected: 'Delivery rejected',
      delivery_cancelled: 'Cancelled',
    },
    action: {
      resend: 'Resend',
      resolve: 'Resolve',
      accept: 'Accept',
      reopen: 'Reopen',
    },
    anchor: {
      current: 'Current',
      outdated: 'Based on old revision',
      stale: 'Fuzzy match',
      lost: 'Anchor lost',
    },
  },
  htmlPreview: {
    // Source | Preview toggle (default preview) + refresh + collapse/expand (height cap toggle)
    tabPreview: 'Preview',
    tabSource: 'Source',
    refresh: 'Refresh',
    expand: 'Expand',
    collapse: 'Collapse',
    // Fullscreen preview (Dialog iframe fills the viewport)
    fullscreen: 'Fullscreen preview',
    fullscreenTitle: 'HTML fullscreen preview',
    fullscreenDesc: 'View the HTML file fullscreen.',
    closeFullscreen: 'Close fullscreen preview',
    // URL resolution in flight (artifactUrlOf chain: readBinary → cache put → loopback URL)
    loading: 'Loading preview…',
    // Source-mode read failure (deps.readArtifact reject → error placeholder + retry)
    sourceLoadFailed: 'Failed to load source',
    // Preview load failure (fallback for unmapped reasons: channel unavailable / write failed / network)
    loadFailed: 'Failed to load preview',
    // 路径非法：fence 内容 trim 后为空或含换行（单条路径语义）
    invalidPath: 'Invalid path',
    // 无法解析路径：相对路径 + resourceBaseDir / session cwd 皆缺（不静默猜基准）
    unresolvedPath: 'Cannot resolve path',
    notFound: 'File not found',
    isDir: 'Path is a directory',
    // 产物边界（白名单退役后的统一准入 = 票据 + 会话树归属）：会话外路径
    outOfScope: 'Not previewable (outside this session artifacts)',
    // 无法定位所属会话（sessionId 缺失，归属通道不可用）
    noSession: 'Cannot resolve the owning session',
    // 产物超过单文件大小上限（端点/通道显式拒绝）
    tooLarge: 'Artifact too large to preview',
    // 权限不足（主机侧 EACCES/EPERM 拒绝读取）
    permissionDenied: 'Permission denied',
    // 目标是非常规文件（FIFO/socket/device，不支持字节读）
    unsupportedFile: 'Not a regular file — cannot read',
  },
  modelSelect: {
    noModel: 'No models available. Import credentials or configure a provider in Settings first.',
    switchModel: 'Switch model',
    searchPlaceholder: 'Search models…',
    noMatch: 'No matching models',
    placeholder: '\u2026',
    // Model popover row-end "default" tag (demo .pt): shown on the row matching config.defaults.defaultModel
    defaultTag: 'Default',
    // Model route group title (U6): aggregation provider group label in the model picker
    // (i18n-finalized key — runtime data side carries a fixed zh name; display side localizes)
    routeGroupTitle: 'Model Routes',
    // Model route row-end badge (U6/GL2): distinguishes route entries from physical models
    routeBadge: 'Route',
    // Route row hit endpoint (M3): endpoint the route's **conditions** currently resolve to ("Conditions → endpoint")
    // Caliber boundary (dmg-r1-1): conditions-only (time window × quota) — burnt soft-avoidance is a
    // pi-side selection-layer rerank persisted in the pi session (no renderer-visible channel), so
    // during a burn's lifetime this badge may differ from the endpoint actually routed.
    routeHitNow: 'Conditions → {name}',
    // Route row with no hit right now (M3): route defined but no endpoint satisfies its conditions
    routeNoHitNow: 'Route · no hit now',
    // Model + thinking aggregate entry (W3a single-icon button; click opens model list + thinking levels) title
    modelThinkingAggregateTitle: 'Model · Thinking',
  },
  thinkingLevel: {
    title: 'Thinking level',
    placeholder: '\u2026',
  },
  command: {
    title: 'Commands',
    builtin: 'Built-in',
    noDescription: 'No detailed description for this command',
    noDocBody: 'No documentation body for this skill',
    // [RD-2#3] SKILL.md read failure (both guard paths rejected / IO error) — explicit failed state, distinct from empty body
    loadFailed: 'Failed to read SKILL.md: ',
    openDir: 'Open containing folder',
    revealFailed: 'Failed to open the folder',
    path: 'Path',
    commandType: 'Extension command',
    builtinCommand: 'Built-in command',
    compactDesc: 'Compact session context',
    noFullDoc: 'No full documentation (description only)',
    metaName: 'Name',
    metaDesc: 'Description',
    frontmatter: 'FRONTMATTER',
    copyFrontmatter: 'Copy frontmatter',
    copyField: 'Copy {key}',
    expand: 'Expand',
    collapse: 'Collapse',
    // Four-symbol system (@ subagent popover)
    newSubagent: '＋ New subagent',
    newSubagentPlaceholder: 'New task',
    // Skill popover selected marker (multi-skill injection D2)
    skillSelected: 'Selected',
    // $ file popover landing cwd path (D7): truncated / failed / empty states
    fileLoadFailed: 'Load failed — click to retry',
    fileTruncated: 'Over 5,000 results — list truncated',
    fileNoResults: 'No matching files in this directory',
    // Feedback row for open-but-empty popover states (prerequisite for "open consumes keys")
    loading: 'Loading',
    noMatches: 'No matches',
  },
  queueBubble: {
    pendingHint: 'Will be sent when the session is free',
    // [D1] occupancy-typed hover hints (long bash occupation makes "what ends" actionable)
    pendingHintCompacting: 'Will be sent after context compaction completes',
    pendingHintBash: 'Will be sent after the command finishes',
    pendingHintHandingOff: 'Handing off — will deliver when it ends',
    pendingHintSettling: 'Will be sent after the current turn ends',
    // Kernel entry state labels (G3: every undelivered message has an explicit shape + state;
    // failed = unified "unconfirmed" — outcome unknown, row shows state while the error bubble carries details)
    stateQueued: 'Queued',
    stateDelivering: 'Sending',
    stateFailed: 'Unconfirmed',
    cancelQueued: 'Cancel queued message',
    cancelUnavailable: 'Already delivered — cannot be cancelled',
    cancelUnavailableWithReason: 'Cannot cancel: {reason}',
    cancelFailed: 'Cancel failed: {msg}',
    // Post-cancel draft-restore failure variants (each failure domain gets its own copy: RPC vs restore vs missing text)
    restoreDraftFailed: 'Cancelled, but restoring to the composer failed: {msg}',
    restoreContentMissing: 'Message cancelled, but its original text could not be recovered — please re-enter it',
    retry: 'Retry sending',
    // failed-row dedup note (second line of row hover title: retrying never delivers twice)
    retryDedupHint: 'Retrying auto-deduplicates — it will not deliver twice',
    retryFailed: 'Retry failed: {msg}',
    // Batch retry (Q5); region label (stack aria-label, carries the entry count)
    retryAll: 'Retry all failed',
    regionLabel: '{n} queued messages',
    // ✎ edit (chat-flow-consistency D6: peek prefill + anchor, available on all rows incl. failed — E7)
    editQueued: 'Edit queued message',
    // Editing banner (rendered while an anchor is held; auto-released by the frame watch when the entry leaves)
    editingBanner: 'Editing queued message · replaces it in place on send',
    editingBannerAbandon: 'Abandon edit',
    editingBannerAbandonHint: 'Release the anchor and keep the text — it can be sent as a new message',
  },
  contextChips: {
    removeFromContext: 'Remove from context',
  },
  changeset: {
    title: 'Changeset',
    generating: 'Generating',
    pendingReview: 'Pending review',
    partiallyReviewed: 'Partially reviewed',
    resolved: 'Resolved',
    superseded: 'Superseded',
    viewDiff: 'View diff for {path}',
  },
  forkNotice: {
    forkedPrefix: 'Forked to background',
    askedPrefix: 'Asked in a new branch',
    branchDone: 'Branch completed',
    branchError: 'Branch errored',
    branchStopped: 'Branch stopped',
    view: 'View',
    viewBranch: 'View branch',
    dismiss: 'Dismiss',
  },
  skillNotice: {
    // C5 recovery hint for budget-exceeded degradation
    degradeBudget: 'Injected as markers (budget exceeded); the model can read the skill files itself. Reduce the number of skills or switch to a model with a larger context window to restore full-text injection',
    degradeWindow: 'Context window info unavailable; injected as markers',
    missing: 'skill {names} not found; passed through as-is',
    readFailed: 'failed to read skill {names}; passed through as-is',
    malformed: 'malformed skill marker; passed through as-is',
    mappingUnavailable: 'skill mapping unavailable; passed through as-is',
  },
  retryIndicator: {
    retrying: 'Retrying',
    autoRetrying: 'Auto-retrying',
    lastFailed: 'Last attempt failed: {error}',
  },
  detail: {
    loading: 'Loading...',
    cannotPreview: 'Cannot preview this file',
    binaryFile: 'Binary file',
    cannotShowDiff: 'Cannot show diff',
    truncated: 'File exceeds 1MB, truncated',
    showDiff: 'Show git diff',
    showPreview: 'Show file content',
    loadFailed: 'Failed to load image',
    noDiff: 'No diff content',
    // [RD-2#2] shiki highlight failure degraded visibly (content still renders as plain text lines)
    highlightFailed: 'Highlight failed — degraded to plain text',
    tabDiff: 'Diff',
    original: 'Original',
    gitStatusTitle: 'Git status',
    emptyTitle: 'No open files',
    emptyHint: 'Click a file in the Git panel, or open a preview from a link in the chat',
    outsideRepo: 'Outside repo',
    copyFilePath: 'Copy path', 
    injectFileRef: 'Add file reference to composer',
    injectToNew: 'Reference in new chat',
    // [chat-html-support §6.9 D9] DetailPane artifact source read (localFile:read allowlist channel) real-failure reasons (error copy before falling back to the cwd channel;
    // out_of_whitelist excluded — that reason falls back to the cwd channel; the html preview chain has left the allowlist channel, preview-side reasons live in the inline container's panel.htmlPreview)
    htmlReasonNotFound: 'File not found',
    htmlReasonIsDir: 'Target is a directory',
  },
  panel: {
    sessionDead: 'Session process exited',
    sessionDeadHint: 'Process terminated unexpectedly. Conversation cannot continue. Try reopening.',
    reopen: 'Reopen',
    reopenFailed: 'Reopen failed: {error}',
    sessionFileLost: 'Session file is missing — history cannot be recovered',
    deleteThisSession: 'Delete this session',
    // [crash-forensics-and-watchdog §3.3 D6 / u3b] Dead-state diagnostics bundle export entry
    exportDiagnostics: 'Export Diagnostics',
    startConversation: 'Type a message to start',
    selectSession: 'Select a session from the left',
    taskFailed: 'Task creation failed: {error}',
    // F7 (remote-host-parity): dedicated copy for session.create cwd_not_found (error carries the runtime message and target directory)
    cwdNotFound: 'Selected directory does not exist on the host, session not created: {error}',
    sendFailed: 'Failed to send message: {error}',
    // ── U4 model/thinking switch failures (model-switch-live-provider-sync §3.4) ──
    // 4 new codes + 2 provider-aggregation codes (AGGREGATION_ROUTE_NOT_IN_SESSION /
    // AGGREGATION_EXTENSION_DISABLED, per provider-aggregation design D1 ③/D9 ②) + general;
    // the 4 pass-through codes fall back to `general`
    // (toast shows the backend message).
    modelSwitch: {
      general: 'Switch failed: {error}',
      sessionActivateFailed: 'Could not restore the session — reopen it from the sidebar',
      modelNotFound: 'This model no longer exists — please pick another',
      providerCredentialMissing: 'This provider has no credential — add the API key in Settings',
      engineModelMissing: 'The engine could not load this model: it attempted to auto-reload the model config but it still failed, which usually means the provider config is wrong — check the model definition and API key in Settings',
      aggregationRouteNotInSession: 'This model route is not available in the current session yet (routes register when a session loads) — start a new session to use it',
      aggregationExtensionDisabled: 'The model route extension is disabled — enable it in Extension Manager first',
      providerInstanceNotInSession: 'This instance is not available in the current session yet (instances register when a session loads) — start a new session to use it',
    },
  },
  ambiguous: {
    title: '「{basename}」 has {count} matches, choose a file to open',
  },
  trace: {
    viewChat: 'Chat',
    viewTrace: 'Trace',
    entriesCount: '{count} entries',
    inContextCount: '{count} in current context',
    compactionCount: '{count} compactions',
    promptVersion: 'system prompt v{version}',
    promptNoTrace: 'system prompt not traced',
    chipAll: 'All',
    chipMessages: 'Messages',
    chipTools: 'Tools',
    chipSystem: 'System',
    chipLifecycle: 'Lifecycle',
    chipBoundaries: 'Boundaries',
    searchPlaceholder: 'Search trace content…',
    contextOnly: 'Current context only',
    contextOnlyHint: 'Hide shadowed and non-context entries — what the model actually sees right now',
    notInContext: 'not in context',
    notInContextBash: 'excluded from context',
    shadowedHint: 'Shadowed by compaction (dimmed, hover to restore)',
    divider: 'Current context boundary · entries above are shadowed',
    emptyNotPersisted: 'Session not persisted yet (visible after the first assistant reply)',
    emptyNoRows: 'No trace entries',
    emptyFiltered: 'No rows match the current filters',
    // RPC degraded banner (§3.1 failure paths: pi RPC failed / inactive session reads the
    // file directly — no live incremental updates)
    degradedFileSource: 'From disk file (live updates unavailable)',
    // B11 ledger truncation degradation (soft-cap stop notice; copy for the truncated flag)
    truncatedLedger: 'Trace ledger reached the 5000-entry cap; appending stopped',
    // SYSTEM no-trace degradation (§3.1: trace pack absent/disabled or legacy session —
    // fetch-current channel lives in the resident extension; button disabled until wired)
    systemNoTraceHint: 'not traced (trace extension not active in that period)',
    systemFetchCurrent: 'Fetch current',
    systemCurrentNotHistory: 'Current value, not historical',
    // Fetch result / error copy (§3.1 failure path C2 wiring; code → key map in TraceToolbar)
    systemFetchedSummary: 'Fetched {count} chars at {time}',
    fetchNotActive: 'Session not active; fetch is only available for active sessions',
    fetchBusy: 'Session is generating/compacting; retry shortly',
    fetchTimeout: 'Fetch timed out; please retry',
    fetchFailed: 'Fetch failed; please retry',
    malformedOpenDir: 'Reveal in folder',
    malformedRevealFailed: 'Failed to open the folder',
    // Fork-source jump (§3.1 sample 5: SESSION row parentSession link -> source session + forkEntryId reveal)
    jumpParent: 'fork source',
    jumpParentTitle: 'Jump to the source session and reveal the fork point',
    jumpTargetNotFound: 'Source session not found (deleted or not in the list)',
    jumpLoadFailed: 'Timed out loading the source session trace, please retry',
    loadFailed: 'Failed to load trace',
    loadFailedHint: 'Retry by reopening the Trace view; if it persists, check the session JSONL file is readable',
    retry: 'Retry',
    loading: 'Loading…',
    malformedLine: 'Unparseable entry (line {line})',
    malformedHint: 'JSONL line {line} is corrupted; open the session JSONL file to inspect',
    // [RD-2#6] corrupted line without a line number (protocol/version drift defense): no line promise, no pointer to a nonexistent line
    malformedLineUnknown: 'Unparseable entry (line unknown)',
    malformedHintUnknownLine: 'JSONL contains a corrupted line (line number unknown)',
    inspectorCopy: 'Copy',
    inspectorCopied: 'Copied',
    inspectorSubtitle: 'From Trace view · full detail of the selected entry',
    // drawer-restyle G13/F26: 1-based footnote matching the header position
    inspectorBlockFootnote: 'Source: session trace JSONL · read-only · block {index} / {total}',
    inspectorRaw: 'Raw entry JSON',
    // [RD-2#5] safeJson guard copy: unserializable (circular refs etc.) / over-limit truncation
    rawJsonUnserializable: '(content could not be serialized for display)',
    rawJsonTruncated: '…(content too large, truncated)',
    // usage right-side hints (disjoint buckets: cacheRead > input is the norm)
    usageUncached: 'uncached',
    usageCacheRead: 'cache hit',
    usageCacheWrite: 'cache write',
    usageInputTotal: '= uncached + hit + write',
    usageReasoning: 'subset of output',
    blockRedacted: '(thinking redacted, original text unavailable)',
    jumpToolResult: 'View tool result →',
  },
  trayWidget: {
    // [RD-2#8] third-party widget meta.progress with non-finite numbers (NaN/Infinity): no progress bar, show unavailable
    progressUnavailable: 'No progress',
  },
}
