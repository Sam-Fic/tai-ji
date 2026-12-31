import type {
  LatestReleaseInfo,
  UpdateActionReceipt,
  UpdateErrorSnapshot,
  UpdateProgress,
  UpdateProgressFrame,
  UpdateStatusSnapshot,
  UpdateStatusSnapshotBase,
  UpdateTransitionEvent,
} from '@taiji/shared'
import { applyUpdatePhaseTransition } from '@taiji/shared'
import type { AssertExact, DomainParamsExact } from './index'
import type * as realUpdateDomain from '../api/domains/update'

export type UpdateDomain = typeof realUpdateDomain

const MOCK_CURRENT_VERSION = '0.0.0'
const MOCK_LATEST_VERSION = '9.9.9'
const MOCK_RELEASE_PUBLISHED_AT = '2026-01-01T00:00:00.000Z'
const MOCK_RELEASE_URL = 'https://example.invalid/release'
const MOCK_UPDATE_STEP_MS = 150

const MOCK_DOWNLOAD_STEPS: readonly UpdateProgress[] = [
  { percent: 0, bytes: 0 },
  { percent: 40, bytes: 410 },
  { percent: 80, bytes: 819 },
  { percent: 100, bytes: 1024 },
]

const MOCK_INSTALL_STEPS: readonly UpdateProgress[] = [
  { percent: 0, bytes: 0 },
  { percent: 100, bytes: 1024 },
]

const mockRelease: LatestReleaseInfo = {
  version: MOCK_LATEST_VERSION,
  tagName: `v${MOCK_LATEST_VERSION}`,
  releaseNotes: '',
  publishedAt: MOCK_RELEASE_PUBLISHED_AT,
  htmlUrl: MOCK_RELEASE_URL,
  assets: {},
}

type Channel<T> = {
  subscribe: (handler: (value: T) => void) => () => void
  broadcast: (value: T) => void
}

function createChannel<T>(): Channel<T> {
  const handlers = new Set<(value: T) => void>()
  return {
    subscribe(handler) {
      handlers.add(handler)
      return () => {
        handlers.delete(handler)
      }
    },
    broadcast(value) {
      for (const handler of Array.from(handlers)) {
        handler(value)
      }
    },
  }
}

type MockState = Exclude<UpdateStatusSnapshot, { phase: 'error' }>

export function createMockUpdateDomain() {
  const progressChannel = createChannel<UpdateProgressFrame>()
  const errorChannel = createChannel<UpdateErrorSnapshot>()
  const receiptChannel = createChannel<UpdateActionReceipt>()

  let state: MockState = {
    currentVersion: MOCK_CURRENT_VERSION,
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    phase: 'idle',
    error: null,
  }
  let releaseKnown = false

  function baseOf(source: UpdateStatusSnapshot): UpdateStatusSnapshotBase {
    return {
      currentVersion: source.currentVersion,
      latestRelease: source.latestRelease,
      preloadedVersion: source.preloadedVersion,
      rateLimited: source.rateLimited,
    }
  }

  function snapshot(): UpdateStatusSnapshot {
    if (state.phase === 'downloading') {
      return { ...baseOf(state), phase: 'downloading', progress: { ...state.progress }, error: null }
    }
    return { ...baseOf(state), phase: state.phase, error: null }
  }

  function requireTransition(event: UpdateTransitionEvent): void {
    if (applyUpdatePhaseTransition(state.phase, event) === null) {
      throw new Error(`update mock: ${event} is not allowed from phase ${state.phase}`)
    }
  }

  function runSequence(steps: ReadonlyArray<() => void>): void {
    if (steps.length === 0) return
    const [first, ...rest] = steps
    setTimeout(() => {
      first()
      runSequence(rest)
    }, MOCK_UPDATE_STEP_MS)
  }

  async function getStatus(): Promise<UpdateStatusSnapshot> {
    return snapshot()
  }

  async function check(force?: boolean): Promise<UpdateStatusSnapshot> {
    if (releaseKnown && force !== true) {
      return snapshot()
    }
    requireTransition('checkStart')
    state = { ...baseOf(state), latestRelease: mockRelease, phase: 'checking', error: null }
    requireTransition('checkFound')
    state = { ...baseOf(state), latestRelease: mockRelease, phase: 'available', error: null }
    releaseKnown = true
    return snapshot()
  }

  async function download(): Promise<UpdateActionReceipt> {
    requireTransition('downloadStart')
    const target = state.latestRelease
    if (target === null) {
      throw new Error('update mock: download requires a checked release')
    }
    state = { ...baseOf(state), phase: 'downloading', progress: MOCK_DOWNLOAD_STEPS[0], error: null }
    progressChannel.broadcast({ phase: 'downloading', progress: MOCK_DOWNLOAD_STEPS[0] })
    runSequence(
      MOCK_DOWNLOAD_STEPS.slice(1).map((progress, index, rest) => () => {
        state = { ...baseOf(state), phase: 'downloading', progress, error: null }
        progressChannel.broadcast({ phase: 'downloading', progress })
        if (index === rest.length - 1) {
          requireTransition('downloadDone')
          state = { ...baseOf(state), phase: 'downloaded', preloadedVersion: target.version, error: null }
        }
      }),
    )
    return { accepted: true, version: target.version }
  }

  async function install(): Promise<UpdateActionReceipt> {
    requireTransition('installStart')
    const target = state.latestRelease
    if (target === null) {
      throw new Error('update mock: install requires a checked release')
    }
    state = { ...baseOf(state), phase: 'replacing', error: null }
    progressChannel.broadcast({ phase: 'replacing', progress: MOCK_INSTALL_STEPS[0] })
    runSequence([
      () => {
        requireTransition('installReplaced')
        progressChannel.broadcast({ phase: 'replacing', progress: MOCK_INSTALL_STEPS[1] })
        state = { ...baseOf(state), phase: 'restarting', error: null }
        progressChannel.broadcast({ phase: 'restarting', progress: MOCK_INSTALL_STEPS[1] })
      },
      () => {
        requireTransition('installDone')
        state = {
          currentVersion: target.version,
          latestRelease: null,
          preloadedVersion: null,
          rateLimited: state.rateLimited,
          phase: 'idle',
          error: null,
        }
        releaseKnown = false
        receiptChannel.broadcast({ accepted: true, version: target.version, piOnly: false })
      },
    ])
    return { accepted: true, version: target.version }
  }

  function onProgress(handler: (frame: UpdateProgressFrame) => void): () => void {
    return progressChannel.subscribe(handler)
  }

  function onError(handler: (errorSnapshot: UpdateErrorSnapshot) => void): () => void {
    return errorChannel.subscribe(handler)
  }

  function onReceipt(handler: (receipt: UpdateActionReceipt) => void): () => void {
    return receiptChannel.subscribe(handler)
  }

  return {
    getStatus,
    check,
    download,
    install,
    onProgress,
    onError,
    onReceipt,
  }
}

export type UpdateDomainParamsExact = AssertExact<DomainParamsExact<UpdateDomain, ReturnType<typeof createMockUpdateDomain>>>

export const update: UpdateDomain = createMockUpdateDomain()
