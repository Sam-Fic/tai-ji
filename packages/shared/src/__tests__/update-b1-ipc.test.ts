import { describe, expect, it } from 'vitest'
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
