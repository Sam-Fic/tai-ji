/**
 * workflow-next overlay copy (B5 G5-4).
 *
 * Namespace shape: default export holds only the `workflowNext` subtree; the aggregator
 * (locales/en-US.ts) spreads it into the `panel` namespace so runtime keys are
 * `panel.workflowNext.*`. Kept in the shell (not @taiji/ui locale) because the consumers
 * are renderer components (workflow-next overlay family), not ui components. Key set must
 * mirror zh-CN/workflow-next.ts exactly (guards: .githooks/check_i18n_locale_sync.py +
 * __tests__/i18n/locale-sync-check.test.ts).
 */
export default {
  workflowNext: {
    /** List empty state */
    listEmpty: 'No workflow runs',
    /** List load failure */
    listError: 'Failed to load workflow runs',
    /** Retry button after failure */
    retry: 'Retry',
    /** Per-row step count */
    stepsCount: '{n} steps',
    /** Run status labels (StatusPill copy; vocabulary = RUN_STATUSES five values) */
    status: {
      running: 'Running',
      interrupted: 'Interrupted',
      completed: 'Completed',
      failed: 'Failed',
      cancelled: 'Canceled',
    },
    /** Detail back-to-list button aria-label */
    backToList: 'Back to list',
    /** Owner liveness fact row label */
    ownerAliveLabel: 'Owner liveness',
    /** Owner liveness three states (true / false / 'unknown'; unknown = cannot prove exit, fail-closed) */
    ownerAlive: {
      true: 'Alive',
      false: 'Exited',
      unknown: 'Unknown',
    },
    /** ownerAlive unknown explicit annotation (why change ops will be rejected) */
    ownerAliveUnknownHint: 'Owner liveness unknown (exit cannot be proven); change operations will be rejected',
    /** Interrupt reason fact row label */
    interruptedReasonLabel: 'Interrupt reason',
    /** Interrupt reason stable token copy (vocabulary = INTERRUPT_REASONS four values) */
    reason: {
      user_stop: 'Stopped by user',
      shutdown: 'Host shutdown',
      tree: 'Session tree collapsed',
      owner_process_exited: 'Owner process exited',
    },
    /** Detail view mode switch aria-label (blueprint DAG default; falls back to list without topology) */
    viewModeAria: 'Step view mode',

    /** Segmented view options */
    viewDag: 'DAG',
    viewList: 'List',

    /** DAG canvas zoom (fit-width baseline + wheel/buttons) */
    dagZoomIn: 'Zoom in',
    dagZoomOut: 'Zoom out',
    dagFit: 'Fit to window',
    dagBackToFit: 'Back to overview',
    dagZoomHint: 'Scroll to zoom · drag to pan',

    /** DAG call-point card and stage copy */
    dagCallPointPlaceholder: 'Not triggered · 0 instances',
    dagCallPointUntriggered: 'Not triggered',
    dagCallPointInstances: '{n} instances',
    dagCallPointFailed: '{n} failed',
    dagClusterStageSub: 'Stage {order} · {count} call points',
    dagClusterStageScript: 'Stage {order} · script only',
    dagDefaultPhase: 'Default phase',
    dagNoCallPoints: 'This run script has no static call points',
    dagNoCallPointsHint: 'Pure gate scripts have no agent/effect calls to draw',
    /** Operation button labels (vocabulary = WORKFLOW_RUN_ACTIONS four values) */
    op: {
      stop: 'Stop',
      discard: 'Discard',
      resume: 'Resume',
      setModel: 'Set model',
    },
    /** Inline failure note for ops */
    opFailed: 'Operation failed: {error}',
    /** Run-level model control aria-label */
    modelControlAria: 'Change run model and thinking level',
    /** User model override badge */
    overrideBadge: 'Overridden by user',
    /** Fallback label when thinking level is unset and model catalog is unknown */
    thinkingDefault: 'Default',
    /** Step kind badges (vocabulary = STEP_KINDS two values) */
    kind: {
      agent: 'Agent',
      effect: 'Effect',
    },
    /** Run detail DAG container aria-label */
    detailDagAria: 'Workflow run DAG graph',
    /** Half-pane conversation waiting for subagent binding */
    conversationWaiting: 'Waiting for subagent session binding',
    /** Half-pane conversation load failure */
    conversationLoadFailed: 'Failed to load conversation',
    /** Half-pane conversation close button aria-label */
    conversationClose: 'Close conversation',
    /** Step status labels (vocabulary = STEP_STATUSES five values) */
    stepStatus: {
      running: 'Running',
      interrupted: 'Interrupted',
      done: 'Done',
      failed: 'Failed',
      cancelled: 'Canceled',
    },
    /** Steps empty state */
    emptySteps: 'No steps',
    /** Run result section label */
    resultLabel: 'Run result',
    /** Result spill pointer note */
    resultSpillNote: 'Result was externalized losslessly; result file is at {ref}',
    /** Set-model dual-select popover */
    setModelDialog: {
      title: 'Switch model and thinking level',
      currentModel: 'Current model',
      noModel: 'Not set',
      modelLabel: 'Model',
      levelLabel: 'Thinking level',
      modelPlaceholder: 'Select a model',
      searchPlaceholder: 'Search provider/modelId',
      levelDefault: 'Default',
      levelDefaultOption: 'Default (highest available level for model)',
      levelUnsupported: 'Not supported by this model',
      levelResetWarn: 'New model does not support "{level}" thinking level; switched back to default',
      modelEmpty: 'No matching models',
      hintUnchanged: 'Selection unchanged',
      hintChanged: 'Applies immediately on confirm',
      cancel: 'Cancel',
      confirm: 'Apply changes',
      confirming: 'Applying...',
    },
  },
}
