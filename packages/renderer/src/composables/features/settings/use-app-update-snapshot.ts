import type { UpdateErrorInfo, UpdateStatusSnapshot } from '@taiji/shared'
import type { UpdateStateContainer } from './use-app-update-state'
import { createNotesAxis } from './use-app-update-notes'
import { resolveErrorMessage, resolveErrorSuggestion } from './use-app-update-errors'

export interface SnapshotApplier { // oe-exempt:20261228:framework:快照应用缝——check/restore/status-sync 三轴共享契约
  applyStatusSnapshot(snapshot: UpdateStatusSnapshot): void
}

function toErrorPayload(error: UpdateErrorInfo): { stage: string; message: string; errorCode?: string; suggestion?: string } {
  return { stage: 'error', message: error.message, errorCode: error.errorCode, suggestion: error.suggestion }
}

export function createSnapshotApplier(state: UpdateStateContainer): SnapshotApplier {
  const { renderReleaseNotes } = createNotesAxis(state)

  function applyStatusSnapshot(snapshot: UpdateStatusSnapshot): void {
    const prevVersion = state.state.latestRelease?.version
    state.state.state = snapshot.phase
    state.state.latestRelease = snapshot.latestRelease
    state.state.percent = snapshot.phase === 'downloading' ? snapshot.progress.percent : 0
    if (snapshot.phase === 'error' && snapshot.error !== null) {
      const payload = toErrorPayload(snapshot.error)
      state.state.errorMessage = resolveErrorMessage(payload)
      state.state.errorSuggestion = resolveErrorSuggestion(payload)
      state.flags.errorHandled = true
    } else {
      state.state.errorMessage = ''
      state.state.errorSuggestion = ''
    }
    if (snapshot.latestRelease !== null && snapshot.latestRelease.version !== prevVersion) {
      renderReleaseNotes(snapshot.latestRelease.releaseNotes)
    }
  }

  return { applyStatusSnapshot }
}
