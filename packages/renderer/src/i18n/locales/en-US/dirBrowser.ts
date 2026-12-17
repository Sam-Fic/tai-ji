/**
 * Directory browser domain copy (remote-host-parity F1/F2/F3, desktop DirectoryBrowserDialog).
 * Shares the `dirBrowser.*` key domain with the mobile shell (the mobile Sheet owns its own
 * key set under the same domain, aligned per MD4).
 */
export default {
  title: 'Browse host directories',
  quickHome: 'Home',
  quickDefault: 'Default session directory',
  upTitle: 'Go up one level',
  pathPlaceholder: 'Absolute path, Enter to jump',
  errorRetry: 'Retry',
  errorUp: 'Go up one level',
  empty: 'Empty directory',
  truncated: 'Too many entries, list truncated',
  selectedLabel: 'To open',
  confirm: 'Choose this directory',
}
