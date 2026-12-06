/**
 * workflow-viz overlay / DAG canvas / Gantt user-facing copy (workflow-visualization
 * U4). en-US mirror of zh-CN/workflow-viz.ts — key sets must match exactly
 * (guards: .githooks/check_i18n_locale_sync.py + locale-sync-check.test.ts).
 */
export default {
  workflowViz: {
    // overlay shell
    overlayTitle: 'Workflow live view',
    overlayClose: 'Close',
    // Plugin overlay aria-label (§6.8 plugin carrier; declaration title pending registry wiring, generic word for now)
    overlayPluginTitle: 'Plugin panel',
    overlayTabRuns: 'Runs',
    overlayTabScheduler: 'Scheduled tasks',
    overlayTabCanvas: 'Canvas',
    runStatusRunning: 'Running',
    runStatusDone: 'Completed',
    // Agent drawer ([2026-10-19] demo-confirmed shape: trace row -> right multi-tab drawer)
    agentDrawerCollapse: 'Collapse drawer',
    /** Drawer header script-name hover title (short scriptName -> absolute script path + copy) */
    agentDrawerScriptPath: 'Script path',
    /** Drawer tab agent-name hover title (short name -> full agent reference + copy) */
    agentDrawerAgentRef: 'Agent reference',
    workflowNotFound: 'Workflow run "{name}" not found (it may have been cleaned up)',
    // Click feedback for non-openable member rows (formerly silent no-op)
    agentCallPendingHint: 'This step has not started yet — nothing to view',
    agentCallNoSessionHint: 'No viewable conversation record for this member yet',
    // DAG canvas
    dagCanvasLabel: 'Workflow structure diagram (DAG)',
    dagZoomHint: 'Scroll to zoom · Drag to pan',
    dagBackToFit: 'Back to overview',
    dagLoading: 'Parsing workflow structure…',
    dagRetryParse: 'Retry parse',
    dagErrorParseFailed: 'DAG parse failed, switched to list view',
    dagErrorNoScriptSource: 'This run was created in a legacy format without a script blueprint',
    dagErrorRecordNotFound: 'No run record found (it may have been cleaned up)',
    dagErrorPathRejected: 'Run record path is not accessible',
    dagErrorChannel: 'Failed to fetch workflow structure',
    noAgentCalls: 'This script has no agent call sites',
    noAgentCallsHint: 'The script only contains script steps with no call sites to show',
    nodeRenderFailed: 'Node render failed',
    legendStopTitle: 'Stop overlay: when a run stops, in-flight instance rows leave the running color — interrupted/cancelled turn neutral gray, failed/time-limited turn red',
    // Call-site card (scheme C three-layer structure: neutral card, status on instance rows)
    callPointKind: 'Call site',
    callPointUntriggered: 'Not triggered',
    callPointInstances: '{n} instance(s)',
    callPointFailed: '{n} failed',
    callPointPlaceholder: 'Not triggered · 0 instances',
    // Unmatched instance groups (D2⑥: zero-hit/ambiguous instances are never dropped
    // silently; shown in a dedicated group below the canvas)
    unmatchedGroupTitle: 'Unmatched instances',
    unmatchedPhaseUnknown: 'No phase',
    unmatchedAmbiguous: 'Ambiguous (matched {n} call sites)',
    unmatchedZeroHit: 'No call site matched',
    // Gantt
    ganttEmpty: 'No timeline data yet',
    ganttBackoffTitle: 'Backoff before retry: {ms}ms',
    ganttAttempt: 'Attempt {n}',
    ganttStateRunning: 'Running',
    ganttStateDone: 'Done',
    ganttStateFailed: 'Failed',
    ganttStateCancelled: 'Cancelled',
    // ── Live panel (workflow-visualization U5: multi-level tabs / trace table / event
    // stream / Gantt subpages) ──
    subpage_trace: 'Calls',
    subpage_events: 'Events',
    subpage_gantt: 'Timeline',
    traceColAgent: 'Agent',
    traceColPhase: 'Phase',
    traceColAttempt: 'Attempt',
    traceColStatus: 'Status',
    traceColStarted: 'Started',
    traceColDuration: 'Duration',
    traceColTokens: 'Token',
    traceColResult: 'Result',
    traceEmpty: 'No agent calls in this run yet',
    statusRetrying: 'Retrying',
    statusSkipped: 'Skipped',
    chipRunning: 'In progress',
    chipSettled: 'Settled',
    statusDone: 'Done',
    statusFailed: 'Failed',
    statusCancelled: 'Cancelled',
    attemptLabel: 'attempt',
    eventsEmpty: 'No event records yet',
    eventsNotFound: 'No event stream record for this run',
    eventsNotFoundHint: 'Legacy-format run or the record has been cleaned up; the event stream is unavailable',
    eventsLoadFailed: 'Failed to load event stream',
    eventsOversize: 'Event stream too large, unavailable',
    eventsOversizeHint: 'This run’s record file exceeds the read limit (32 MB); the event stream cannot be shown. The run itself is unaffected',
    retry: 'Retry',
    agentTabWaiting: 'Waiting for execution data (member record not yet created)…',
    truncatedHint: 'Fields truncated (2KB per-field cap): {fields}. Truncated content is display-only; view the full text via the run state file',
    ganttUnavailable: 'Timeline view unavailable; segment summary shown below',
    ganttAttemptSegments: 'Attempt segments',
    ganttPhaseBands: 'Phase bands',
    ganttPhaseTurns: 'Phase turns',
    scriptOnly: 'Script-only',
    scriptOnlyHint: 'This phase dispatched no agent calls (script execution only)',
    clusterStageSub: 'Stage {order} · {count} call site(s)',
    clusterStageScript: 'Stage {order} · script-only',
    phaseSettled: 'Settled',
    turnCount: '{count} turns',
    phaseEventsTitle: 'Phase events',
    phaseEventsUnavailable: 'Event stream unavailable (retry from the Events subpage)',
    phaseEventsEmpty: 'No events belong to this phase',
  },
}
