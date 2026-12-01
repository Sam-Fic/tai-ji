import {
  DEFAULT_COMPATIBLE_RESTART_HANDLER,
  executeCompatRestartDisposition,
} from '../../../apps/electron/main/update/compat-restart.ts'

export function manifest(decision = 'compatible') {
  return {
    schemaVersion: 1,
    canonicalVersion: 1,
    generatedBy: 'probe',
    fromRange: 1,
    entries: [{
      fromVersion: '0.0.1',
      decision,
      reasons: [],
      fastPath: true,
      faces: [],
      reportHash: 'a'.repeat(64),
      chain: [],
    }],
  }
}

export async function runDisposition(options = {}) {
  const { handler, currentVersion = '0.0.1' } = options
  const compat = 'compat' in options ? options.compat : manifest()
  const calls = []
  const logs = []
  let quitCalled = false
  const boundHandler = handler === undefined
    ? { onCompatibleRestart: async (context) => { calls.push(context) } }
    : handler
  const result = await executeCompatRestartDisposition({
    compat,
    currentVersion,
    toVersion: '0.0.2',
    handler: boundHandler,
    scheduleQuit: () => { quitCalled = true },
    warn: (message) => logs.push(message),
  })
  return { result, calls, logs, quitCalled, boundHandler }
}

export { DEFAULT_COMPATIBLE_RESTART_HANDLER }
