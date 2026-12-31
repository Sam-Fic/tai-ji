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
import {
  B1_UPDATE_CHECK_REQUEST_TYPE,
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  B1_UPDATE_RESULT_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
  B1_UPDATE_MESSAGE_TYPES,
  B1_UPDATE_FRAME_DIRECTIONS,
  B1_MAIN_TO_RUNTIME_MESSAGE_TYPES,
  B1_RUNTIME_TO_MAIN_MESSAGE_TYPES,
  B1_UPDATE_ACTIONS,
  B1_RESULT_ACTION_DIRECTIONS,
  B1_UPDATE_OUTCOMES,
  B1_UPDATE_RESULT_REF_KINDS,
  isB1UpdateCheckResult,
  isB1UpdateResultRef,
  isB1UpdateCheckRequest,
  isB1UpdateDownloadRequest,
  isB1UpdateInstallRequest,
  isB1UpdateInstallAccepted,
  isB1UpdateProgressFrame,
  isB1UpdateResultFrame,
  isB1UpdateMessage,
  type B1UpdateResultFrame,
} from '../update-b1-ipc'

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

// ======== 来源：update-b1-ipc.test.ts（2026-12 并簇，test-growth 文件数棘轮恢复动作）========
// B1 委托升级 IPC 帧契约（主进程 ↔ runtime 帧字面量 / 方向集合 / 词表 / 守卫）。
// 同目录零 mock 同域并簇：B1 帧族是 update 域的 IPC 方言，与上方 update-domain 节同被测域。
// （B1 常量与守卫 import 在文件顶部，与 update-domain 同块）
const INSTALL_ACCEPTED = {
  type: B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  accepted: true as const,
  version: '0.14.0',
  piOnly: false,
}

function successResult(action: 'check' | 'download' | 'install'): B1UpdateResultFrame {
  if (action === 'check') {
    return { type: B1_UPDATE_RESULT_TYPE, action, outcome: 'success', checkResult: { info: null, rateLimited: false }, resultRef: null, error: null }
  }
  const kind = action === 'download' ? 'preloaded-json' : 'update-result-json'
  return { type: B1_UPDATE_RESULT_TYPE, action, outcome: 'success', checkResult: null, resultRef: { kind, path: '/data/update/x.json' }, error: null }
}

function failureResult(action: 'check' | 'download' | 'install'): B1UpdateResultFrame {
  return { type: B1_UPDATE_RESULT_TYPE, action, outcome: 'failure', checkResult: null, resultRef: null, error: { message: 'boom', errorCode: 'boom_code' } }
}

describe('B1 message type literals', () => {
  it('六类消息类型字面量恒定', () => {
    expect(B1_UPDATE_CHECK_REQUEST_TYPE).toBe('b1.update.check')
    expect(B1_UPDATE_DOWNLOAD_REQUEST_TYPE).toBe('b1.update.download')
    expect(B1_UPDATE_INSTALL_REQUEST_TYPE).toBe('b1.update.install')
    expect(B1_UPDATE_INSTALL_ACCEPTED_TYPE).toBe('b1.update.install.accepted')
    expect(B1_UPDATE_RESULT_TYPE).toBe('b1.update.result')
    expect(B1_UPDATE_PROGRESS_TYPE).toBe('b1.update.progress')
  })

  it('消息类型总表恰为七值且互异', () => {
    expect([...B1_UPDATE_MESSAGE_TYPES]).toEqual([
      'b1.update.check',
      'b1.update.download',
      'b1.update.install',
      'b1.update.install.accepted',
      'b1.update.result',
      'b1.update.progress',
      'b1.update.proxy',
    ])
    expect(new Set(B1_UPDATE_MESSAGE_TYPES).size).toBe(7)
  })
})

describe('B1 direction sets', () => {
  it('方向词表恰为两值', () => {
    expect([...B1_UPDATE_FRAME_DIRECTIONS]).toEqual(['main-to-runtime', 'runtime-to-main'])
  })

  it('两固定方向集合与 result 帧合起来无遗漏无重复覆盖总表，且两集合不相交', () => {
    const fixed = [...B1_MAIN_TO_RUNTIME_MESSAGE_TYPES, ...B1_RUNTIME_TO_MAIN_MESSAGE_TYPES]
    const all = [...fixed, B1_UPDATE_RESULT_TYPE].sort()
    expect(all).toEqual([...B1_UPDATE_MESSAGE_TYPES].sort())
    expect(new Set(fixed).size).toBe(fixed.length)
    for (const t of B1_RUNTIME_TO_MAIN_MESSAGE_TYPES) {
      expect(B1_MAIN_TO_RUNTIME_MESSAGE_TYPES).not.toContain(t)
    }
    expect(B1_MAIN_TO_RUNTIME_MESSAGE_TYPES).toContain(B1_UPDATE_CHECK_REQUEST_TYPE)
    expect(B1_MAIN_TO_RUNTIME_MESSAGE_TYPES).toContain(B1_UPDATE_DOWNLOAD_REQUEST_TYPE)
    expect(B1_MAIN_TO_RUNTIME_MESSAGE_TYPES).toContain(B1_UPDATE_INSTALL_ACCEPTED_TYPE)
    expect(B1_RUNTIME_TO_MAIN_MESSAGE_TYPES).toContain(B1_UPDATE_INSTALL_REQUEST_TYPE)
    expect(B1_RUNTIME_TO_MAIN_MESSAGE_TYPES).toContain(B1_UPDATE_PROGRESS_TYPE)
  })

  it('result 帧方向由 action 判别：check/download 上行 runtime→main、install 下行 main→runtime', () => {
    expect(B1_RESULT_ACTION_DIRECTIONS.check).toBe('runtime-to-main')
    expect(B1_RESULT_ACTION_DIRECTIONS.download).toBe('runtime-to-main')
    expect(B1_RESULT_ACTION_DIRECTIONS.install).toBe('main-to-runtime')
  })
})

describe('B1 vocabulary tables', () => {
  it('action/outcome/refKind 词表值域恒定', () => {
    expect([...B1_UPDATE_ACTIONS]).toEqual(['check', 'download', 'install'])
    expect([...B1_UPDATE_OUTCOMES]).toEqual(['success', 'failure'])
    expect([...B1_UPDATE_RESULT_REF_KINDS]).toEqual(['update-result-json', 'preloaded-json'])
  })
})

describe('isB1UpdateCheckRequest', () => {
  it('无参委托请求 { type } 通过', () => {
    expect(isB1UpdateCheckRequest({ type: 'b1.update.check' })).toBe(true)
    expect(isB1UpdateMessage({ type: 'b1.update.check' })).toBe(true)
  })

  it('force 布尔两态与缺省均通过，非布尔拒绝', () => {
    expect(isB1UpdateCheckRequest({ type: 'b1.update.check', force: true })).toBe(true)
    expect(isB1UpdateCheckRequest({ type: 'b1.update.check', force: false })).toBe(true)
    expect(isB1UpdateCheckRequest({ type: 'b1.update.check', force: 'yes' })).toBe(false)
    expect(isB1UpdateMessage({ type: 'b1.update.check', force: 'yes' })).toBe(false)
  })

  it('缺 type、未知 type、非对象拒绝', () => {
    expect(isB1UpdateCheckRequest({})).toBe(false)
    expect(isB1UpdateCheckRequest({ type: 'b1.update.frobnicate' })).toBe(false)
    expect(isB1UpdateCheckRequest('b1.update.check')).toBe(false)
    expect(isB1UpdateCheckRequest(null)).toBe(false)
    expect(isB1UpdateMessage({ type: 'b1.update.frobnicate' })).toBe(false)
    expect(isB1UpdateMessage(null)).toBe(false)
    expect(isB1UpdateMessage('x')).toBe(false)
  })
})

describe('isB1UpdateDownloadRequest', () => {
  it('版本号化委托请求通过', () => {
    expect(isB1UpdateDownloadRequest({ type: 'b1.update.download', version: '0.14.0' })).toBe(true)
    expect(isB1UpdateMessage({ type: 'b1.update.download', version: '0.14.0' })).toBe(true)
  })

  it('缺 version、空 version、类型不符拒绝', () => {
    expect(isB1UpdateDownloadRequest({ type: 'b1.update.download' })).toBe(false)
    expect(isB1UpdateDownloadRequest({ type: 'b1.update.download', version: '' })).toBe(false)
    expect(isB1UpdateDownloadRequest({ type: 'b1.update.download', version: 42 })).toBe(false)
    expect(isB1UpdateDownloadRequest({ type: 'b1.update.check', version: '0.14.0' })).toBe(false)
  })
})

describe('isB1UpdateInstallRequest', () => {
  it('无参安装请求通过', () => {
    expect(isB1UpdateInstallRequest({ type: 'b1.update.install' })).toBe(true)
    expect(isB1UpdateMessage({ type: 'b1.update.install' })).toBe(true)
  })

  it('缺 type、类型不符、非对象拒绝', () => {
    expect(isB1UpdateInstallRequest({})).toBe(false)
    expect(isB1UpdateInstallRequest({ type: 'b1.update.check' })).toBe(false)
    expect(isB1UpdateInstallRequest(7)).toBe(false)
  })
})

describe('isB1UpdateInstallAccepted', () => {
  it('受理凭据 accepted+version+piOnly 通过（piOnly 两态）', () => {
    expect(isB1UpdateInstallAccepted(INSTALL_ACCEPTED)).toBe(true)
    expect(isB1UpdateMessage(INSTALL_ACCEPTED)).toBe(true)
    expect(isB1UpdateInstallAccepted({ ...INSTALL_ACCEPTED, piOnly: true })).toBe(true)
  })

  it('缺 piOnly、缺 version、accepted 非 true、类型不符拒绝', () => {
    expect(isB1UpdateInstallAccepted({ ...INSTALL_ACCEPTED, piOnly: undefined })).toBe(false)
    expect(isB1UpdateInstallAccepted({ ...INSTALL_ACCEPTED, version: undefined })).toBe(false)
    expect(isB1UpdateInstallAccepted({ ...INSTALL_ACCEPTED, accepted: false })).toBe(false)
    expect(isB1UpdateInstallAccepted({ ...INSTALL_ACCEPTED, version: '' })).toBe(false)
    expect(isB1UpdateInstallAccepted({ type: 'b1.update.result', accepted: true, version: '0.14.0', piOnly: true })).toBe(false)
  })
})

describe('isB1UpdateProgressFrame', () => {
  it('三阶段进度事件通过（与 l0 progress 帧同形状）', () => {
    expect(isB1UpdateProgressFrame({ type: 'b1.update.progress', phase: 'downloading', progress: { percent: 42 } })).toBe(true)
    expect(isB1UpdateProgressFrame({ type: 'b1.update.progress', phase: 'replacing', progress: { percent: 60, bytes: 8 } })).toBe(true)
    expect(isB1UpdateProgressFrame({ type: 'b1.update.progress', phase: 'restarting', progress: { percent: 100 } })).toBe(true)
    expect(isB1UpdateMessage({ type: 'b1.update.progress', phase: 'downloading', progress: { percent: 1 } })).toBe(true)
  })

  it('缺 progress、未知 phase、类型不符拒绝', () => {
    expect(isB1UpdateProgressFrame({ type: 'b1.update.progress', phase: 'downloading' })).toBe(false)
    expect(isB1UpdateProgressFrame({ type: 'b1.update.progress', phase: 'idle', progress: { percent: 1 } })).toBe(false)
    expect(isB1UpdateProgressFrame({ phase: 'downloading', progress: { percent: 1 } })).toBe(false)
    expect(isB1UpdateProgressFrame({ type: 'b1.update.progress', phase: 'downloading', progress: { percent: 101 } })).toBe(false)
  })
})

describe('isB1UpdateResultFrame', () => {
  it('六支合法样本逐支通过（action×outcome 全组合）', () => {
    for (const action of B1_UPDATE_ACTIONS) {
      expect(isB1UpdateResultFrame(successResult(action))).toBe(true)
      expect(isB1UpdateResultFrame(failureResult(action))).toBe(true)
      expect(isB1UpdateMessage(successResult(action))).toBe(true)
      expect(isB1UpdateMessage(failureResult(action))).toBe(true)
    }
  })

  it('check 成功载荷校验：有新版与限额未知三态均通过', () => {
    expect(isB1UpdateCheckResult({ info: null, rateLimited: false })).toBe(true)
    expect(isB1UpdateCheckResult({ info: { version: '0.14.0' }, rateLimited: false })).toBe(true)
    expect(isB1UpdateCheckResult({ info: null, rateLimited: true })).toBe(true)
    expect(isB1UpdateCheckResult({ info: { version: 3 }, rateLimited: false })).toBe(false)
    expect(isB1UpdateCheckResult({ info: { noVersion: true }, rateLimited: false })).toBe(false)
    expect(isB1UpdateCheckResult({ rateLimited: false })).toBe(false)
    expect(isB1UpdateCheckResult(null)).toBe(false)
  })

  it('resultRef 校验：kind 词表内 + 非空路径通过，其余拒绝', () => {
    expect(isB1UpdateResultRef({ kind: 'update-result-json', path: '/data/update/update-result.json' })).toBe(true)
    expect(isB1UpdateResultRef({ kind: 'preloaded-json', path: '/data/update/preloaded-update.json' })).toBe(true)
    expect(isB1UpdateResultRef({ kind: 'frobnicate', path: '/x' })).toBe(false)
    expect(isB1UpdateResultRef({ kind: 'update-result-json', path: '' })).toBe(false)
    expect(isB1UpdateResultRef({ kind: 'update-result-json' })).toBe(false)
    expect(isB1UpdateResultRef('/x')).toBe(false)
  })

  it('success 分支不得携带 error；check 成功不得携带 resultRef；download/install 成功不得携带 checkResult', () => {
    const withError = { ...successResult('download'), error: { message: 'x' } }
    expect(isB1UpdateResultFrame(withError)).toBe(false)
    const checkWithRef = { ...successResult('check'), resultRef: { kind: 'update-result-json', path: '/x' } }
    expect(isB1UpdateResultFrame(checkWithRef)).toBe(false)
    const downloadWithCheck = { ...successResult('download'), checkResult: { info: null, rateLimited: false } }
    expect(isB1UpdateResultFrame(downloadWithCheck)).toBe(false)
  })

  it('failure 分支必须携带 error 且不得携带 checkResult/resultRef', () => {
    const withoutError = { ...failureResult('install'), error: null }
    expect(isB1UpdateResultFrame(withoutError)).toBe(false)
    const emptyError = { ...failureResult('install'), error: { message: '' } }
    expect(isB1UpdateResultFrame(emptyError)).toBe(false)
    const withRef = { ...failureResult('install'), resultRef: { kind: 'update-result-json', path: '/x' } }
    expect(isB1UpdateResultFrame(withRef)).toBe(false)
  })

  it('未知 action/outcome 拒绝', () => {
    expect(isB1UpdateResultFrame({ type: 'b1.update.result', action: 'frobnicate', outcome: 'success', checkResult: null, resultRef: null, error: null })).toBe(false)
    expect(isB1UpdateResultFrame({ type: 'b1.update.result', action: 'check', outcome: 'pending', checkResult: null, resultRef: null, error: null })).toBe(false)
    expect(isB1UpdateResultFrame({ type: 'b1.update.install', action: 'check', outcome: 'success', checkResult: null, resultRef: null, error: null })).toBe(false)
  })
})

describe('isB1UpdateMessage dispatch', () => {
  it('六类型样本各自经总入口分发通过', () => {
    const samples = [
      { type: B1_UPDATE_CHECK_REQUEST_TYPE },
      { type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '0.14.0' },
      { type: B1_UPDATE_INSTALL_REQUEST_TYPE },
      INSTALL_ACCEPTED,
      successResult('install'),
      { type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 10 } },
    ]
    for (const sample of samples) {
      expect(isB1UpdateMessage(sample)).toBe(true)
    }
  })

  it('未知类型与畸形载荷在总入口拒绝', () => {
    expect(isB1UpdateMessage({ type: 'runtime-ready' })).toBe(false)
    expect(isB1UpdateMessage({ type: 'b1.update' })).toBe(false)
    expect(isB1UpdateMessage({})).toBe(false)
    expect(isB1UpdateMessage([])).toBe(false)
  })
})
