import { check, checkEq, finish, read } from './_assert.mjs'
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
  isUpdateRpcRequestPayload,
} from '../../packages/shared/src/update-domain.ts'
import { CLIENT_MESSAGE_TYPES } from '../../packages/shared/src/protocol.ts'

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1
}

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

function idleSnapshot() {
  return {
    phase: 'idle',
    currentVersion: '0.13.20',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    error: null,
  }
}

checkEq('update.status 帧字面量', UPDATE_STATUS_FRAME_TYPE, 'update.status')
checkEq('update.check 帧字面量', UPDATE_CHECK_FRAME_TYPE, 'update.check')
checkEq('update.download 帧字面量', UPDATE_DOWNLOAD_FRAME_TYPE, 'update.download')
checkEq('update.install 帧字面量', UPDATE_INSTALL_FRAME_TYPE, 'update.install')
checkEq('update.progress 帧字面量', UPDATE_PROGRESS_FRAME_TYPE, 'update.progress')
checkEq('update.error 帧字面量', UPDATE_ERROR_FRAME_TYPE, 'update.error')

checkEq('客户端帧集合恰为四 RPC', UPDATE_CLIENT_FRAME_TYPES.join(','), 'update.status,update.check,update.download,update.install')
checkEq('服务端帧集合恰为两广播', UPDATE_SERVER_FRAME_TYPES.join(','), 'update.progress,update.error')
for (const t of UPDATE_SERVER_FRAME_TYPES) {
  check(`广播帧 ${t} 不在客户端方向集合`, !UPDATE_CLIENT_FRAME_TYPES.includes(t))
}
for (const t of UPDATE_CLIENT_FRAME_TYPES) {
  check(`RPC 帧 ${t} 不在服务端方向集合`, !UPDATE_SERVER_FRAME_TYPES.includes(t))
}
for (const unknown of ['update.frobnicate', 'update', 'status.update']) {
  check(`未知方法 ${unknown} 不属于任一帧集合`, !UPDATE_CLIENT_FRAME_TYPES.includes(unknown) && !UPDATE_SERVER_FRAME_TYPES.includes(unknown))
}
for (const t of UPDATE_CLIENT_FRAME_TYPES) {
  check(`CLIENT_MESSAGE_TYPES 运行时清单登记 ${t}`, CLIENT_MESSAGE_TYPES.includes(t))
}

check('status RPC：idle 快照 reply 通过校验', isUpdateStatusSnapshot(idleSnapshot()) === true)
const checkedSnapshot = { ...idleSnapshot(), latestRelease: latestRelease(), preloadedVersion: '0.14.0' }
check('check RPC：检查后快照 reply 通过校验（远端最新 + preloaded 在场）', isUpdateStatusSnapshot(checkedSnapshot) === true)
check('check RPC：限额未知三态（latestRelease=null + rateLimited=true）通过校验', isUpdateStatusSnapshot({ ...idleSnapshot(), rateLimited: true }) === true)
check('download RPC：受理凭据 reply 通过校验', isUpdateActionReceipt({ accepted: true, version: '0.14.0' }) === true)
check('install RPC：受理凭据 reply 通过校验', isUpdateActionReceipt({ accepted: true, version: '0.14.0' }) === true)
check('四 RPC 请求均为无参载荷', isUpdateRpcRequestPayload({}) === true)

check('progress 广播：downloading 帧在位', isUpdateProgressFrame({ phase: 'downloading', progress: { percent: 42 } }) === true)
check('progress 广播：replacing 帧在位', isUpdateProgressFrame({ phase: 'replacing', progress: { percent: 60, bytes: 8 } }) === true)
check('progress 广播：restarting 帧在位', isUpdateProgressFrame({ phase: 'restarting', progress: { percent: 100 } }) === true)
check('error 广播：error 相位快照在位', isUpdateErrorSnapshot({ ...idleSnapshot(), phase: 'error', error: { message: 'download failed', errorCode: 'sha256_mismatch' } }) === true)

const downloadingMissingProgress = {
  phase: 'downloading',
  currentVersion: '0.13.20',
  latestRelease: latestRelease(),
  preloadedVersion: null,
  rateLimited: false,
  progress: undefined,
  error: null,
}
check('非法 payload：下载中快照缺进度值拒绝', isUpdateStatusSnapshot(downloadingMissingProgress) === false)
check('非法 payload：快照缺 currentVersion 拒绝', isUpdateStatusSnapshot({ phase: 'idle', latestRelease: null, preloadedVersion: null, rateLimited: false, error: null }) === false)
check('非法 payload：受理凭据缺 version 拒绝', isUpdateActionReceipt({ accepted: true }) === false)
check('非法 payload：progress 帧缺进度值拒绝', isUpdateProgressFrame({ phase: 'downloading' }) === false)
check('非法 payload：progress 帧未知阶段拒绝', isUpdateProgressFrame({ phase: 'idle', progress: { percent: 1 } }) === false)
check('非法 payload：error 广播缺错误信息拒绝', isUpdateErrorSnapshot({ ...idleSnapshot(), phase: 'error', error: null }) === false)
check('非法 payload：请求载荷带未知键拒绝', isUpdateRpcRequestPayload({ frobnicate: true }) === false)
check('非法 payload：百分比越界拒绝', isUpdateProgress({ percent: 101 }) === false)

const inTable = [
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
for (const [from, event, to] of inTable) {
  checkEq(`转移表内 ${from} + ${event}`, applyUpdatePhaseTransition(from, event), to)
}
const legal = new Set(inTable.map(([from, event]) => `${from}|${event}`))
let outTableChecked = 0
let outTableRejected = 0
for (const from of UPDATE_PHASES) {
  for (const event of UPDATE_TRANSITION_EVENTS) {
    if (legal.has(`${from}|${event}`)) continue
    outTableChecked += 1
    if (applyUpdatePhaseTransition(from, event) === null) outTableRejected += 1
  }
}
checkEq('状态机转移表外组合全数拒绝', outTableRejected, outTableChecked)
check('转移表外组合确实存在（穷举非空）', outTableChecked > 0)
for (const p of UPDATE_PROGRESS_PHASES) {
  check(`进度承载阶段 ${p} 在状态机词表内`, UPDATE_PHASES.includes(p))
}

const protocolSource = read('packages/shared/src/protocol.ts')
const domainSource = read('packages/shared/src/update-domain.ts')

checkEq('ClientMessageType 联合登记四 RPC 帧', countOccurrences(protocolSource, "  | 'update.status' | 'update.check' | 'update.download' | 'update.install'\n"), 2)
checkEq('ServerMessageType 联合登记两广播帧', countOccurrences(protocolSource, "  | 'update.progress' | 'update.error'\n"), 1)
checkEq('CLIENT_MESSAGE_TYPES 清单登记四 RPC 帧', countOccurrences(protocolSource, "  'update.check', 'update.download', 'update.install', 'update.status',\n"), 1)
for (const m of [
  "  'update.status': Record<string, never>\n",
  "  'update.check': UpdateCheckRequestPayload\n",
  "  'update.download': Record<string, never>\n",
  "  'update.install': Record<string, never>\n",
]) {
  checkEq(`ClientMessageMap 登记 ${m.trim()}`, countOccurrences(protocolSource, m), 1)
}
check('update.check 请求 payload 形状单源在 update-domain.ts（UpdateCheckRequestPayload 定义在场）', domainSource.includes('export interface UpdateCheckRequestPayload') && domainSource.includes('export function isUpdateCheckRequestPayload'))
for (const m of [
  "  'update.status': UpdateStatusSnapshot\n",
  "  'update.check': UpdateStatusSnapshot\n",
  "  'update.download': UpdateActionReceipt\n",
  "  'update.install': UpdateActionReceipt\n",
  "  'update.progress': UpdateProgressFrame\n",
  "  'update.error': UpdateErrorSnapshot\n",
]) {
  checkEq(`ServerMessageMapBase 登记 ${m.trim()}`, countOccurrences(protocolSource, m), 1)
}
for (const m of [
  "  'update.status': ServerMessageMap['update.status']\n",
  "  'update.check': ServerMessageMap['update.check']\n",
  "  'update.download': ServerMessageMap['update.download']\n",
  "  'update.install': ServerMessageMap['update.install']\n",
]) {
  checkEq(`ReplyPayloadMap 登记 ${m.trim()}`, countOccurrences(protocolSource, m), 1)
}
check('runtime.restart 帧登记先例仍在位', protocolSource.includes("  | 'runtime.restart'\n") && protocolSource.includes("  'runtime.restart': Record<string, never>\n"))

checkEq('update-domain.ts 四 RPC 帧方向锚定 ClientMessageType', countOccurrences(domainSource, 'satisfies ClientMessageType'), 4)
checkEq('update-domain.ts 两广播帧方向锚定 ServerMessageType', countOccurrences(domainSource, 'satisfies ServerMessageType'), 2)

finish()
