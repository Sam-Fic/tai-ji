import { register } from 'tsx/esm/api'
register()

import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { check, checkEq, finish, repoRoot, stripComments } from './_assert.mjs'

const shared = await import('../../packages/shared/src/index.ts')
const platformApi = await import('../../packages/core/src/platform/port.ts')
const wsClient = await import('../../packages/core/src/transport/ws-client.ts')
const updateApi = await import('../../packages/core/src/transport/api/domains/update.ts')
const eventsApi = await import('../../packages/core/src/transport/api/events.ts')
const pendingApi = await import('../../packages/core/src/transport/api/pending.ts')
const mockModule = await import('../../packages/core/src/transport/mock/update.ts')

const {
  UPDATE_STATUS_FRAME_TYPE,
  UPDATE_CHECK_FRAME_TYPE,
  UPDATE_DOWNLOAD_FRAME_TYPE,
  UPDATE_INSTALL_FRAME_TYPE,
  UPDATE_PROGRESS_FRAME_TYPE,
  UPDATE_ERROR_FRAME_TYPE,
  isUpdateActionReceipt,
  isUpdateProgress,
  isUpdateRpcRequestPayload,
  isUpdateStatusSnapshot,
} = shared

const sentFrames = []
let socketState = platformApi.WS_READY_STATE.CONNECTING
const fakeSocket = {
  get readyState() {
    return socketState
  },
  send(data) {
    sentFrames.push(JSON.parse(String(data)))
  },
  close() {
    socketState = platformApi.WS_READY_STATE.CLOSED
  },
  onopen: null,
  onclose: null,
  onmessage: null,
  onerror: null,
}

platformApi.providePlatform({
  kind: 'mobile',
  storage: {
    async get() {
      return null
    },
    async set() {},
    async remove() {},
  },
  webSocket: {
    create() {
      return fakeSocket
    },
  },
})

wsClient.connect('mock://update-core-api-probe', { auth: 'skip' })
socketState = platformApi.WS_READY_STATE.OPEN
fakeSocket.onopen()

function serverMsg(type, id, payload) {
  return { type, id, payload }
}

function idleSnapshot() {
  return {
    currentVersion: '0.13.20',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    phase: 'idle',
    error: null,
  }
}

function acceptedReceipt() {
  return { accepted: true, version: '0.14.0' }
}

function progressFrame() {
  return { phase: 'downloading', progress: { percent: 35, bytes: 350 } }
}

function errorSnapshot() {
  return {
    currentVersion: '0.13.20',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    phase: 'error',
    error: { message: 'download failed mid-flight', errorCode: 'UPDATE_DOWNLOAD_FAILED' },
  }
}

async function runActionRound(roundTag) {
  const cases = [
    { name: 'getStatus', call: () => updateApi.getStatus(), frameType: UPDATE_STATUS_FRAME_TYPE, reply: idleSnapshot() },
    { name: 'check', call: () => updateApi.check(), frameType: UPDATE_CHECK_FRAME_TYPE, reply: idleSnapshot() },
    { name: 'download', call: () => updateApi.download(), frameType: UPDATE_DOWNLOAD_FRAME_TYPE, reply: acceptedReceipt() },
    { name: 'install', call: () => updateApi.install(), frameType: UPDATE_INSTALL_FRAME_TYPE, reply: acceptedReceipt() },
  ]
  const roundIds = []
  for (const actionCase of cases) {
    const before = sentFrames.length
    const promise = actionCase.call()
    check(`${roundTag} ${actionCase.name} 经 WS 出站恰 1 帧`, sentFrames.length === before + 1)
    const frame = sentFrames[sentFrames.length - 1]
    roundIds.push(frame.id)
    checkEq(`${roundTag} ${actionCase.name} 出站帧类型`, frame.type, actionCase.frameType)
    check(`${roundTag} ${actionCase.name} 线上载荷为空对象请求形状`, isUpdateRpcRequestPayload(frame.payload))
    check(`${roundTag} ${actionCase.name} 命令 id 为非空字符串`, typeof frame.id === 'string' && frame.id.length > 0)
    check(
      `${roundTag} ${actionCase.name} 帧序列化往返形状不变`,
      JSON.stringify(JSON.parse(JSON.stringify(frame))) === JSON.stringify(frame),
    )
    pendingApi.resolveEnvelope(serverMsg(actionCase.frameType, frame.id, actionCase.reply))
    const resolved = await promise
    check(`${roundTag} ${actionCase.name} 回程原样 resolve`, JSON.stringify(resolved) === JSON.stringify(actionCase.reply))
  }
  check(`${roundTag} 四动作命令 id 互不重复`, new Set(roundIds).size === cases.length)
  return roundIds
}

const roundOneIds = await runActionRound('R1')
const roundTwoIds = await runActionRound('R2')
check(
  '幂等重跑：两轮命令 id 各自唯一且互不相交',
  new Set([...roundOneIds, ...roundTwoIds]).size === roundOneIds.length + roundTwoIds.length,
)

{
  const before = sentFrames.length
  const promise = updateApi.download()
  const frame = sentFrames[sentFrames.length - 1]
  checkEq('失败向：重发 download 仍出一帧', sentFrames.length, before + 1)
  pendingApi.resolveEnvelope(serverMsg('error', frame.id, { code: 'UPDATE_DOWNLOAD_BUSY', message: 'busy' }))
  let rejected = null
  try {
    await promise
  } catch (err) {
    rejected = err
  }
  check('失败向：error envelope 按 code 拒绝动作回程', rejected !== null && rejected.code === 'UPDATE_DOWNLOAD_BUSY')

{
  const before = sentFrames.length
  const promise = updateApi.check(true)
  const frame = sentFrames[sentFrames.length - 1]
  checkEq('force 向：check(true) 出站恰 1 帧', sentFrames.length, before + 1)
  checkEq('force 向：check(true) 线上载荷携带 force=true', typeof frame.payload === 'object' && frame.payload !== null && frame.payload.force === true, true)
  check('force 向：check(true) 帧序列化往返形状不变', JSON.stringify(JSON.parse(JSON.stringify(frame))) === JSON.stringify(frame))
  pendingApi.resolveEnvelope(serverMsg(UPDATE_CHECK_FRAME_TYPE, frame.id, idleSnapshot()))
  await promise
}

{
  const before = sentFrames.length
  const promise = updateApi.check()
  const frame = sentFrames[sentFrames.length - 1]
  checkEq('缺省向：check() 出站恰 1 帧', sentFrames.length, before + 1)
  checkEq('缺省向：check() 线上载荷为空对象（无 force 字段）', typeof frame.payload === 'object' && frame.payload !== null && Object.keys(frame.payload).length === 0, true)
  pendingApi.resolveEnvelope(serverMsg(UPDATE_CHECK_FRAME_TYPE, frame.id, idleSnapshot()))
  await promise
}
}

const progressFrames = []
const errorSnapshots = []
{
  eventsApi.dispatchGlobal(serverMsg(UPDATE_PROGRESS_FRAME_TYPE, 'probe-pre-1', progressFrame()))
  eventsApi.dispatchGlobal(serverMsg(UPDATE_ERROR_FRAME_TYPE, 'probe-pre-2', errorSnapshot()))
  const offProgress = updateApi.onProgress((frame) => progressFrames.push(frame))
  const offError = updateApi.onError((snapshot) => errorSnapshots.push(snapshot))
  check('订阅先注册后触发：注册前帧不追溯送达', progressFrames.length === 0 && errorSnapshots.length === 0)

  eventsApi.dispatchGlobal(serverMsg(UPDATE_PROGRESS_FRAME_TYPE, 'probe-1', progressFrame()))
  checkEq('progress 通道触发到达', progressFrames.length, 1)
  check('progress 通道载荷逐字段送达', JSON.stringify(progressFrames[0]) === JSON.stringify(progressFrame()))
  check('progress 触发时 error 通道未触发不误投', errorSnapshots.length === 0)

  eventsApi.dispatchGlobal(serverMsg(UPDATE_ERROR_FRAME_TYPE, 'probe-2', errorSnapshot()))
  checkEq('error 通道触发到达', errorSnapshots.length, 1)
  check('error 通道载荷逐字段送达', JSON.stringify(errorSnapshots[0]) === JSON.stringify(errorSnapshot()))
  checkEq('error 触发时 progress 通道不误投', progressFrames.length, 1)

  eventsApi.dispatchGlobal(serverMsg('config.defaults', 'probe-3', { defaultModel: 'mock/model' }))
  check('无关类型帧两通道均不误投', progressFrames.length === 1 && errorSnapshots.length === 1)

  offProgress()
  offError()
  eventsApi.dispatchGlobal(serverMsg(UPDATE_PROGRESS_FRAME_TYPE, 'probe-4', progressFrame()))
  eventsApi.dispatchGlobal(serverMsg(UPDATE_ERROR_FRAME_TYPE, 'probe-5', errorSnapshot()))
  check('退订后两通道均不误投', progressFrames.length === 1 && errorSnapshots.length === 1)
}

{
  const realKeys = Object.keys(updateApi).sort()
  const mockKeys = Object.keys(mockModule.update).sort()
  checkEq('mock 与真实现成员字段集逐键一致', mockKeys.join(','), realKeys.join(','))
  check('mock 成员与真实现成员均为函数', realKeys.every((key) => typeof mockModule.update[key] === 'function'))
  check(
    '真实现成员恰为四动作加三订阅',
    realKeys.join(',') === ['check', 'download', 'getStatus', 'install', 'onError', 'onProgress', 'onReceipt'].join(','),
  )
}

{
  const mock = mockModule.createMockUpdateDomain()
  const checked = await mock.check()
  check('mock check 回程为合法状态快照', isUpdateStatusSnapshot(checked) && checked.phase === 'available')
  const receipt = await mock.download()
  check('mock download 回程为合法受理回执', isUpdateActionReceipt(receipt))
  const mid = await mock.getStatus()
  check('mock 下载中快照为合法状态快照', isUpdateStatusSnapshot(mid))
  checkEq('mock 下载中快照阶段为 downloading', mid.phase, 'downloading')
  check('mock 下载中快照带进度值字段（同形状约束）', isUpdateProgress(mid.progress))
  check('mock 下载中进度百分比为数值', typeof mid.progress.percent === 'number')
}

{
  const mock = mockModule.createMockUpdateDomain()
  const first = await mock.check()
  checkEq('mock check 首查进入 available', first.phase, 'available')
  await mock.download()
  const cached = await mock.check()
  checkEq('mock check 非 force 命中已检缓存直回当前快照（downloading 不重走检查周期）', cached.phase, 'downloading')
  let forcedThrew = null
  try {
    await mock.check(true)
  } catch (err) {
    forcedThrew = err
  }
  check('mock check force=true 跳过缓存重走检查周期（downloading 态 checkStart 表外转移 fail-fast）', forcedThrew !== null)
}

{
  const visited = new Set()
  const queue = ['packages/core/src/transport/api/domains/update.ts']
  const bareSpecifiers = new Set()
  const electronHits = []
  while (queue.length > 0 && visited.size < 200) {
    const rel = queue.shift()
    if (visited.has(rel)) continue
    visited.add(rel)
    const abs = path.join(repoRoot, rel)
    if (!existsSync(abs)) continue
    const source = stripComments(readFileSync(abs, 'utf8'))
    if (/\belectronAPI\b/i.test(source)) {
      electronHits.push(`${rel}:electronAPI`)
    }
    for (const match of source.matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const specifier = match[1]
      if (/electron/i.test(specifier)) {
        electronHits.push(`${rel}:${specifier}`)
      }
      if (!specifier.startsWith('.')) {
        bareSpecifiers.add(specifier)
        continue
      }
      const base = path.join(path.dirname(rel), specifier)
      const candidates = [base, `${base}.ts`, `${base}.js`, path.join(base, 'index.ts')]
      const hit = candidates.find((candidate) => existsSync(path.join(repoRoot, candidate)))
      if (hit !== undefined && !visited.has(hit)) {
        queue.push(hit)
      }
    }
  }
  check('api 面 import 闭包可静态遍历且自成一体', visited.size > 1, `visited=${visited.size}`)
  check('api 面零 Electron IPC 依赖（源码扫描）', electronHits.length === 0, electronHits.join(' | '))
  check('api 面裸依赖零 electron 包名', [...bareSpecifiers].every((specifier) => !/electron/i.test(specifier)), [...bareSpecifiers].join(','))
}

finish()
process.exit(0)
