/**
 * model-tiers composer tier-entry copy (F8/F9/F11/F15/F17, model-tiers wave-2).
 * Runtime key = panel.modelTiers.* (merged into the panel namespace in locales/en-US.ts,
 * same pattern as workflow-viz). Wording mirrors the zh-CN file slot by slot.
 */
export default {
  modelTiers: {
    /** Trigger button title (icon-only button, full name lives in the tooltip) */
    title: 'Dispatch model tiers',
    /** Popover heading */
    heading: 'Tiers',
    /** Inherit state (no session override file): status text on the heading row */
    sourceGlobal: 'Global default',
    /** Override-state heading-row link (remove the session override, back to the global table) */
    restoreInherit: 'Restore global',
    /** Empty state */
    empty: 'No tiers yet',
    addTier: 'New tier',
    addPlaceholder: 'Tier name',
    addConfirm: 'Add',
    addCancel: 'Cancel',
    /** Name validation failure (user-facing wording matching extension-protocol MODEL_TIER_ID_PATTERN) */
    addInvalidName: 'Tier id must be 2-24 chars: lowercase letter first, only lowercase letters, digits, underscore, hyphen',
    addDuplicate: 'Tier id already exists',
    /** Missing model (fixed label + config value in the title tooltip) */
    modelMissing: 'Model unavailable',
    modelMissingSub: '{model} (no longer in catalog)',
    pickModel: 'Pick model',
    pickLevel: 'Thinking level',
    /** Tier without an explicit thinkingLevel (default = highest available level at dispatch) */
    levelDefault: 'Default',
    remove: 'Remove tier',
    /** "Applied" flash (E24: driven by the write-success fact, shown on reply read-back) */
    flash: 'Applied',
    /** Corrupt-table state (view.status = invalid: explicit error, no fallback; B9-family UI) */
    invalidTitle: 'Tier table corrupted',
    invalidHint: '{path}: {reason}',
    /** Load failure (loadError shown explicitly, ADR-0122 ⑧) */
    loadError: 'Failed to load the tier table: {msg}',
    /** Write failure (writeError shown explicitly, table keeps its pre-write value) */
    writeError: 'Save failed: {msg}',
    /** Single-flight lock hit (shown on the heading row while writing) */
    writing: 'Saving…',
  },
}
