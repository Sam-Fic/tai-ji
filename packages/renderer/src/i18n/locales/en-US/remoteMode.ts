/**
 * Remote-mode minimal handling copy for host-scoped capabilities
 * (remote-host-parity F25–F32 / E20).
 *
 * Keyspace mirrors REMOTE_HANDLING_HINTS in renderer lib remote-mode-handling.ts; ui
 * package components (OAuthDialog / CodingPlanSection / SourceImportSection) consume the
 * same keys through the shared runtime vue-i18n instance.
 */
export default {
  /** MS1 (F25): remote session JSONL export (sidebar export entry) */
  exportLocalOnly: 'Only local sessions can be exported',
  /** MS2 (F26): remote TTS (synthesis and cache live on the host) */
  speakDisabled:
    'Text-to-speech is unavailable in remote mode: audio is generated and cached on the host. Use local mode to speak.',
  /** MS3 (F27): remote attachment/image picking (guide to the paste / drag-drop upload path) */
  attachPickGuide: 'Use paste or drag-and-drop to add attachments (content will be uploaded to the host)',
  /** MS4 (F28): remote extension local-directory install (directory checks run on the host) */
  extensionDirInstall:
    'Local directory installs must be done on the host (remote mode supports npm / git sources only)',
  /** MS5 (F29): remote callback-type OAuth (callback server binds the host loopback) */
  oauthCallback:
    'Callback-based sign-in is not supported in remote mode. Use device-code sign-in or operate on the host machine.',
  /** MS6 (F30): remote quota cookie refresh (refresh writes client-side secrets) */
  quotaCookieRefresh: 'Refresh the login state on the host side',
  /** MS7 (F31): migration import scans the host (detectSources runs in the remote runtime) */
  importScanHost: 'Will scan configurations on host {hostname}',
  /** MS7 (F31): migration import scans this machine (local-mode copy) */
  importScanLocal: 'Will scan configurations on this machine',
  /** MS8 (F32): remote reveal-in-folder (client Finder cannot open host paths) */
  revealDisabled: 'Opening the host file location in a local folder is unavailable in remote mode',
}
