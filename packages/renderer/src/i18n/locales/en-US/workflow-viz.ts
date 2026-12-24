/**
 * workflow-viz overlay workspace shell / scheduler / canvas list user-facing copy
 * (overlay refactor). en-US mirror of zh-CN/workflow-viz.ts — key sets must match
 * exactly (guards: .githooks/check_i18n_locale_sync.py + locale-sync-check.test.ts).
 *
 * [B6 G6-2b legacy removal] Old workflow-viz-specific copy (DAG canvas / Gantt / live
 * panel / instance page / event stream / model-thinking entry / legacy workflow list
 * page) is gone with the old components; workflow domain new UI copy lives in
 * workflow-next.ts (panel.workflowNext.*). Only keys still consumed by the workspace
 * shell and the scheduler/canvas list panes remain here.
 */
export default {
  workflowViz: {
    // overlay shell
    overlayTitle: 'Workflow live view',
    overlayClose: 'Close',
    // Plugin overlay aria-label (§6.8 plugin carrier; declaration title pending registry wiring, generic word for now)
    overlayPluginTitle: 'Plugin panel',
    overlayTabScheduler: 'Scheduled tasks',
    overlayTabCanvas: 'Canvas',
    overlayTabArtifact: 'Artifact',
    overlayTabArtifactList: 'Review bench',
    workflowNotFound: 'Workflow run "{name}" not found (it may have been cleaned up)',
    retry: 'Retry',
    // ── overlay two-level tab shell chrome (overlay refactor L1/L2) ──
    overlayL1Workflow: 'Workflows',
    overlayTabWorkflowList: 'Workflow list',
    overlayTabSchedulerList: 'Task list',
    overlayTabCanvasList: 'Canvas list',
    l1TablistAriaLabel: 'Overlay views',
    l2TablistAriaLabel: 'Secondary tabs',
    tabClose: 'Close {title}',
    // Scheduler list page (ViewHost carries the plugin tree; container holds title/desc only)
    schedulerListTitle: 'Scheduled tasks',
    schedulerListDesc: 'Scheduled tasks of this session (plugin-pushed tree: same data and actions as the composer quick panel).',
    // Canvas list page (phase tag + must-fix count; phase wording sourced from panel.canvas.phase*)
    canvasListTitle: 'Canvas list',
    canvasListDesc: 'Problem-solving canvases of this session (create via the composer tray form; zero-canvas sessions rely on the agent’s canvas_enter).',
    canvasListEmpty: 'No canvases in this session yet',
    canvasListLoadFailed: 'Failed to load the canvas list',
    canvasMustFixTag: '{n} must-fix',
  },
}
