import { describe, expect, it } from 'vitest'
import {
  UPDATE_STATUS_FRAME_TYPE,
  UPDATE_CHECK_FRAME_TYPE,
  UPDATE_DOWNLOAD_FRAME_TYPE,
  UPDATE_INSTALL_FRAME_TYPE,
  UPDATE_PROGRESS_FRAME_TYPE,
  UPDATE_ERROR_FRAME_TYPE,
  UPDATE_CLIENT_FRAME_TYPES,
  UPDATE_SERVER_FRAME_TYPES,
  UPDATE_PHASES,
  UPDATE_TRANSITION_EVENTS,
  UPDATE_PROGRESS_PHASES,
  applyUpdatePhaseTransition,
  isUpdateProgress,
  isUpdateStatusSnapshot,
  isUpdateErrorSnapshot,
  isUpdateProgressFrame,
  isUpdateActionReceipt,
  isUpdateCheckRequestPayload,
  isUpdateRpcRequestPayload,
  type UpdateStatusSnapshot,
} from '../update-domain'

function latestRelease(version = '0.14.0') {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: '',
    publishedAt: '2026-01-01T00:00:00Z',
    htmlUrl: 'https://example.invalid/release',
    assets: {},
  }
}

function idleSnapshot(): UpdateStatusSnapshot {
  return {
    phase: 'idle',
    currentVersion: '0.13.20',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    error: null,
  }
}

describe('update frame type literals', () => {
  it('四个 RPC 帧字面量恒定', () => {
    expect(UPDATE_STATUS_FRAME_TYPE).toBe('update.status')
    expect(UPDATE_CHECK_FRAME_TYPE).toBe('update.check')
    expect(UPDATE_DOWNLOAD_FRAME_TYPE).toBe('update.download')
    expect(UPDATE_INSTALL_FRAME_TYPE).toBe('update.install')
  })

  it('两个广播帧字面量恒定', () => {
    expect(UPDATE_PROGRESS_FRAME_TYPE).toBe('update.progress')
    expect(UPDATE_ERROR_FRAME_TYPE).toBe('update.error')
  })

  it('客户端帧集合恰为四 RPC，服务端帧集合恰为两广播，两集合不相交', () => {
    expect([...UPDATE_CLIENT_FRAME_TYPES]).toEqual(['update.status', 'update.check', 'update.download', 'update.install'])
    expect([...UPDATE_SERVER_FRAME_TYPES]).toEqual(['update.progress', 'update.error'])
    for (const t of UPDATE_SERVER_FRAME_TYPES) {
      expect(UPDATE_CLIENT_FRAME_TYPES).not.toContain(t)
    }
    for (const t of UPDATE_CLIENT_FRAME_TYPES) {
      expect(UPDATE_SERVER_FRAME_TYPES).not.toContain(t)
    }
  })

  it('未知方法名不属于任一帧集合', () => {
    for (const unknown of ['update.frobnicate', 'update', 'update.', 'status.update']) {
      expect(UPDATE_CLIENT_FRAME_TYPES).not.toContain(unknown)
      expect(UPDATE_SERVER_FRAME_TYPES).not.toContain(unknown)
    }
  })
})

describe('update phase transition table', () => {
  const inTable: Array<[typeof UPDATE_PHASES[number], typeof UPDATE_TRANSITION_EVENTS[number], typeof UPDATE_PHASES[number]]> = [
    ['idle', 'checkStart', 'checking'],
    ['checking', 'checkFound', 'available'],
    ['checking', 'checkNotFound', 'idle'],
    ['checking', 'checkFailed', 'error'],
    ['available', 'checkStart', 'checking'],
    ['available', 'downloadStart', 'downloading'],
    ['downloading', 'downloadDone', 'downloaded'],
    ['downloading', 'downloadFailed', 'error'],
    ['downloaded', 'checkStart', 'checking'],
    ['downloaded', 'installStart', 'replacing'],
    ['replacing', 'installReplaced', 'restarting'],
    ['replacing', 'installDone', 'idle'],
    ['replacing', 'installFailed', 'error'],
    ['restarting', 'installDone', 'idle'],
    ['restarting', 'installFailed', 'error'],
    ['error', 'checkStart', 'checking'],
    ['error', 'downloadStart', 'downloading'],
    ['error', 'installStart', 'replacing'],
  ]

  it('表内转移逐条命中预期目标', () => {
    for (const [from, event, to] of inTable) {
      expect(applyUpdatePhaseTransition(from, event)).toBe(to)
    }
  })

  it('表外转移全部拒绝（穷举非表内组合）', () => {
    const legal = new Set(inTable.map(([from, event]) => `${from}|${event}`))
    for (const from of UPDATE_PHASES) {
      for (const event of UPDATE_TRANSITION_EVENTS) {
        if (legal.has(`${from}|${event}`)) continue
        expect(applyUpdatePhaseTransition(from, event)).toBeNull()
      }
    }
  })

  it('终端收终路径在表内：replacing/restarting 经 installDone 回 idle，error 非死端', () => {
    expect(UPDATE_PHASES).toContain('replacing')
    expect(UPDATE_PHASES).toContain('restarting')
    expect(applyUpdatePhaseTransition('restarting', 'installDone')).toBe('idle')
    expect(applyUpdatePhaseTransition('error', 'checkStart')).toBe('checking')
  })

  it('进度承载阶段词表与状态机词表对齐（reusing update.ts UpdateStage 词汇）', () => {
    expect([...UPDATE_PROGRESS_PHASES]).toEqual(['downloading', 'replacing', 'restarting'])
    for (const p of UPDATE_PROGRESS_PHASES) {
      expect(UPDATE_PHASES).toContain(p)
    }
  })
})

describe('isUpdateProgress', () => {
  it('percent 必需且限 0-100，bytes 可选', () => {
    expect(isUpdateProgress({ percent: 0 })).toBe(true)
    expect(isUpdateProgress({ percent: 100 })).toBe(true)
    expect(isUpdateProgress({ percent: 42.5, bytes: 1024 })).toBe(true)
    expect(isUpdateProgress({ percent: 42, bytes: 0 })).toBe(true)
  })

  it('缺 percent、越界、非有限数、负 bytes 逐项拒绝', () => {
    expect(isUpdateProgress({})).toBe(false)
    expect(isUpdateProgress({ bytes: 1 })).toBe(false)
    expect(isUpdateProgress({ percent: 101 })).toBe(false)
    expect(isUpdateProgress({ percent: -1 })).toBe(false)
    expect(isUpdateProgress({ percent: Number.NaN })).toBe(false)
    expect(isUpdateProgress({ percent: Number.POSITIVE_INFINITY })).toBe(false)
    expect(isUpdateProgress({ percent: '50' })).toBe(false)
    expect(isUpdateProgress({ percent: 50, bytes: -1 })).toBe(false)
    expect(isUpdateProgress({ percent: 50, bytes: 'x' })).toBe(false)
    expect(isUpdateProgress(null)).toBe(false)
    expect(isUpdateProgress('50%')).toBe(false)
    expect(isUpdateProgress([50])).toBe(false)
  })
})

describe('isUpdateStatusSnapshot', () => {
  it('idle 态快照通过', () => {
    expect(isUpdateStatusSnapshot(idleSnapshot())).toBe(true)
  })

  it('下载中快照必须携带进度值（页面重载后 status 拉取可见进度的承载形态）', () => {
    const downloading: UpdateStatusSnapshot = {
      phase: 'downloading',
      currentVersion: '0.13.20',
      latestRelease: latestRelease(),
      preloadedVersion: null,
      rateLimited: false,
      progress: { percent: 42 },
      error: null,
    }
    expect(isUpdateStatusSnapshot(downloading)).toBe(true)
    const withoutProgress = { ...downloading, progress: undefined }
    expect(isUpdateStatusSnapshot(withoutProgress)).toBe(false)
    const badPercent = { ...downloading, progress: { percent: 142 } }
    expect(isUpdateStatusSnapshot(badPercent)).toBe(false)
    const withBytes: UpdateStatusSnapshot = { ...downloading, progress: { percent: 42, bytes: 2048 } }
    expect(isUpdateStatusSnapshot(withBytes)).toBe(true)
  })

  it('下载中快照不得携带错误', () => {
    const snapshot = { ...idleSnapshot(), phase: 'downloading', progress: { percent: 1 }, error: { message: 'x' } }
    expect(isUpdateStatusSnapshot(snapshot)).toBe(false)
  })

  it('error 态快照必须携带错误信息', () => {
    const errored: UpdateStatusSnapshot = {
      ...idleSnapshot(),
      phase: 'error',
      error: { message: 'download failed', errorCode: 'sha256_mismatch' },
    }
    expect(isUpdateStatusSnapshot(errored)).toBe(true)
    const withoutError = { ...errored, error: null }
    expect(isUpdateStatusSnapshot(withoutError)).toBe(false)
    const emptyMessage = { ...errored, error: { message: '' } }
    expect(isUpdateStatusSnapshot(emptyMessage)).toBe(false)
  })

  it('非下载非错误阶段错误必须为 null（额外字段容忍，前向兼容）', () => {
    for (const phase of ['idle', 'checking', 'available', 'downloaded', 'replacing', 'restarting'] as const) {
      expect(isUpdateStatusSnapshot({ ...idleSnapshot(), phase })).toBe(true)
      expect(isUpdateStatusSnapshot({ ...idleSnapshot(), phase, progress: { percent: 5 } })).toBe(true)
      expect(isUpdateStatusSnapshot({ ...idleSnapshot(), phase, error: { message: 'x' } })).toBe(false)
    }
  })

  it('缺必填字段逐项拒绝', () => {
    expect(isUpdateStatusSnapshot(null)).toBe(false)
    expect(isUpdateStatusSnapshot('idle')).toBe(false)
    expect(isUpdateStatusSnapshot([])).toBe(false)
    expect(isUpdateStatusSnapshot({})).toBe(false)
    expect(isUpdateStatusSnapshot({ ...idleSnapshot(), currentVersion: 1 })).toBe(false)
    expect(isUpdateStatusSnapshot({ ...idleSnapshot(), latestRelease: { noVersion: true } })).toBe(false)
    expect(isUpdateStatusSnapshot({ ...idleSnapshot(), preloadedVersion: 3 })).toBe(false)
    expect(isUpdateStatusSnapshot({ ...idleSnapshot(), rateLimited: 'no' })).toBe(false)
    expect(isUpdateStatusSnapshot({ ...idleSnapshot(), phase: 'frobnicating' })).toBe(false)
    expect(isUpdateStatusSnapshot({ ...idleSnapshot(), phase: undefined })).toBe(false)
  })
})

describe('isUpdateErrorSnapshot', () => {
  it('error 相位快照通过、其他相位拒绝', () => {
    const errored: UpdateStatusSnapshot = {
      ...idleSnapshot(),
      phase: 'error',
      error: { message: 'install failed' },
    }
    expect(isUpdateErrorSnapshot(errored)).toBe(true)
    expect(isUpdateErrorSnapshot(idleSnapshot())).toBe(false)
    expect(isUpdateErrorSnapshot(null)).toBe(false)
  })
})

describe('isUpdateProgressFrame', () => {
  it('downloading/replacing/restarting 三阶段合法帧通过', () => {
    expect(isUpdateProgressFrame({ phase: 'downloading', progress: { percent: 10 } })).toBe(true)
    expect(isUpdateProgressFrame({ phase: 'replacing', progress: { percent: 60, bytes: 8 } })).toBe(true)
    expect(isUpdateProgressFrame({ phase: 'restarting', progress: { percent: 100 } })).toBe(true)
  })

  it('非进度阶段与缺进度值拒绝', () => {
    expect(isUpdateProgressFrame({ phase: 'idle', progress: { percent: 10 } })).toBe(false)
    expect(isUpdateProgressFrame({ phase: 'available', progress: { percent: 10 } })).toBe(false)
    expect(isUpdateProgressFrame({ phase: 'error', progress: { percent: 10 } })).toBe(false)
    expect(isUpdateProgressFrame({ phase: 'downloading' })).toBe(false)
    expect(isUpdateProgressFrame({ phase: 'downloading', progress: { percent: -3 } })).toBe(false)
    expect(isUpdateProgressFrame({ progress: { percent: 1 } })).toBe(false)
    expect(isUpdateProgressFrame('downloading')).toBe(false)
  })
})

describe('isUpdateActionReceipt', () => {
  it('受理凭据 accepted=true + 版本回显通过', () => {
    expect(isUpdateActionReceipt({ accepted: true, version: '0.14.0' })).toBe(true)
  })

  it('缺版本、空版本、accepted 非 true 拒绝', () => {
    expect(isUpdateActionReceipt({ accepted: true })).toBe(false)
    expect(isUpdateActionReceipt({ accepted: true, version: '' })).toBe(false)
    expect(isUpdateActionReceipt({ accepted: false, version: '0.14.0' })).toBe(false)
    expect(isUpdateActionReceipt({ version: '0.14.0' })).toBe(false)
    expect(isUpdateActionReceipt(null)).toBe(false)
    expect(isUpdateActionReceipt('accepted')).toBe(false)
  })
})

describe('isUpdateRpcRequestPayload', () => {
  it('四 RPC 请求均为无参载荷：空对象通过', () => {
    expect(isUpdateRpcRequestPayload({})).toBe(true)
  })

  it('带键与非对象载荷拒绝', () => {
    expect(isUpdateRpcRequestPayload({ version: '0.14.0' })).toBe(false)
    expect(isUpdateRpcRequestPayload({ force: true })).toBe(false)
    expect(isUpdateRpcRequestPayload(null)).toBe(false)
    expect(isUpdateRpcRequestPayload([])).toBe(false)
    expect(isUpdateRpcRequestPayload('{}')).toBe(false)
  })
})

describe('isUpdateCheckRequestPayload', () => {
  it('空载荷与 force 布尔两态通过', () => {
    expect(isUpdateCheckRequestPayload({})).toBe(true)
    expect(isUpdateCheckRequestPayload({ force: true })).toBe(true)
    expect(isUpdateCheckRequestPayload({ force: false })).toBe(true)
  })

  it('force 非布尔与非对象载荷拒绝', () => {
    expect(isUpdateCheckRequestPayload({ force: 'yes' })).toBe(false)
    expect(isUpdateCheckRequestPayload({ version: '0.14.0' })).toBe(false)
    expect(isUpdateCheckRequestPayload(null)).toBe(false)
    expect(isUpdateCheckRequestPayload([])).toBe(false)
    expect(isUpdateCheckRequestPayload('{}')).toBe(false)
  })
})
