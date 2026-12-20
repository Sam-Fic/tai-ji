/**
 * model-tiers composer tier-entry copy (F8/F9/F11/F15/F17, model-tiers wave-2).
 * Runtime key = panel.modelTiers.* (merged into the panel namespace in locales/en-US.ts,
 * same pattern as workflow-viz). Wording mirrors the zh-CN file slot by slot.
 */
export default {
  modelTiers: {
    /** Trigger button title + popover title (demo `.bar-btn[data-act="open-tiers"]` title) */
    title: 'Dispatch model tiers',
    /** Subtitle (demo .p-sub): what this table is for, one line */
    subtitle: 'Pass the tier id when delegating via subagent / workflow tools',
    /** Source badge two states (E24, derived from session-override file existence) */
    sourceSession: 'Session override',
    sourceGlobal: 'Inherits global default',
    /** Inherit-state hint (demo .inherit-hint): editing copies the default table into a session override */
    inheritHint: 'Using the global default tier table from Settings. Editing any entry creates an override for this session (copied from the current table); other sessions are unaffected.',
    /** Empty state (demo .empty) */
    empty: 'No tiers yet. Add one below, or configure the global default in Settings.',
    addTier: 'Add tier',
    addPlaceholder: 'Tier id (custom, e.g. fast / deep)',
    addConfirm: 'Add',
    addCancel: 'Cancel',
    /** Name validation failure (user-facing wording matching extension-protocol MODEL_TIER_ID_PATTERN) */
    addInvalidName: 'Tier id must be 2-24 chars: lowercase letter first, only lowercase letters, digits, underscore, hyphen',
    addDuplicate: 'Tier id already exists',
    /** Footer (demo .p-foot: save-on-change + effect boundary) */
    footer: 'Saved on change · applies from the next message',
    restoreInherit: 'Restore inherited global default',
    /** F15 missing model (demo .pick-btn.missing: fixed l1 + annotated config value as l2) */
    modelMissing: 'Model unavailable',
    modelMissingSub: '{model} (no longer in catalog)',
    pickModel: 'Pick model',
    pickLevel: 'Thinking level',
    /** Tier without an explicit thinkingLevel (default = highest available level at dispatch) */
    levelDefault: 'Default (highest)',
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
    /** Single-flight lock hit (buttons disabled while writing, title hint) */
    writing: 'Saving…',
  },
}
