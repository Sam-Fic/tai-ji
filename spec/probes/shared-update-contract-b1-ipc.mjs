import { check, checkEq, finish, read } from './_assert.mjs'
import {
  B1_UPDATE_CHECK_REQUEST_TYPE,
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  B1_UPDATE_RESULT_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
  B1_UPDATE_PROXY_HINT_TYPE,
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
  isB1UpdateProxyHint,
  isB1UpdateResultFrame,
  isB1UpdateMessage,
} from '../../packages/shared/src/update-b1-ipc.ts'
import { UPDATE_CHANNEL_SEMANTICS } from '../../packages/shared/src/ipc-channels.ts'

const TYPE_VALIDATORS = new Map([
  [B1_UPDATE_CHECK_REQUEST_TYPE, isB1UpdateCheckRequest],
  [B1_UPDATE_DOWNLOAD_REQUEST_TYPE, isB1UpdateDownloadRequest],
  [B1_UPDATE_INSTALL_REQUEST_TYPE, isB1UpdateInstallRequest],
  [B1_UPDATE_INSTALL_ACCEPTED_TYPE, isB1UpdateInstallAccepted],
  [B1_UPDATE_RESULT_TYPE, isB1UpdateResultFrame],
  [B1_UPDATE_PROGRESS_TYPE, isB1UpdateProgressFrame],
  [B1_UPDATE_PROXY_HINT_TYPE, isB1UpdateProxyHint],
])

const LEGAL_SAMPLES = new Map([
  [B1_UPDATE_CHECK_REQUEST_TYPE, { type: B1_UPDATE_CHECK_REQUEST_TYPE }],
  [B1_UPDATE_DOWNLOAD_REQUEST_TYPE, { type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '0.14.0' }],
  [B1_UPDATE_INSTALL_REQUEST_TYPE, { type: B1_UPDATE_INSTALL_REQUEST_TYPE }],
  [B1_UPDATE_INSTALL_ACCEPTED_TYPE, { type: B1_UPDATE_INSTALL_ACCEPTED_TYPE, accepted: true, version: '0.14.0', piOnly: false }],
  [B1_UPDATE_PROGRESS_TYPE, { type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 42 } }],
  [B1_UPDATE_PROXY_HINT_TYPE, { type: B1_UPDATE_PROXY_HINT_TYPE, proxyUrl: 'http://proxy.test:8080' }],
])

function successResult(action) {
  if (action === 'check') {
    return { type: B1_UPDATE_RESULT_TYPE, action, outcome: 'success', checkResult: { info: null, rateLimited: false }, resultRef: null, error: null }
  }
  const kind = action === 'download' ? 'preloaded-json' : 'update-result-json'
  return { type: B1_UPDATE_RESULT_TYPE, action, outcome: 'success', checkResult: null, resultRef: { kind, path: '/data/update/x.json' }, error: null }
}

function failureResult(action) {
  return { type: B1_UPDATE_RESULT_TYPE, action, outcome: 'failure', checkResult: null, resultRef: null, error: { message: 'install failed', errorCode: 'swap_failed' } }
}

checkEq('b1.update.check 字面量', B1_UPDATE_CHECK_REQUEST_TYPE, 'b1.update.check')
checkEq('b1.update.download 字面量', B1_UPDATE_DOWNLOAD_REQUEST_TYPE, 'b1.update.download')
checkEq('b1.update.install 字面量', B1_UPDATE_INSTALL_REQUEST_TYPE, 'b1.update.install')
checkEq('b1.update.install.accepted 字面量', B1_UPDATE_INSTALL_ACCEPTED_TYPE, 'b1.update.install.accepted')
checkEq('b1.update.result 字面量', B1_UPDATE_RESULT_TYPE, 'b1.update.result')
checkEq('b1.update.progress 字面量', B1_UPDATE_PROGRESS_TYPE, 'b1.update.progress')
checkEq('b1.update.proxy 字面量', B1_UPDATE_PROXY_HINT_TYPE, 'b1.update.proxy')

checkEq('方向词表恰为两值', B1_UPDATE_FRAME_DIRECTIONS.join(','), 'main-to-runtime,runtime-to-main')
checkEq('词表 action 恰三值', B1_UPDATE_ACTIONS.join(','), 'check,download,install')
checkEq('词表 outcome 恰两值', B1_UPDATE_OUTCOMES.join(','), 'success,failure')
checkEq('词表 refKind 恰两值', B1_UPDATE_RESULT_REF_KINDS.join(','), 'update-result-json,preloaded-json')

const fixed = [...B1_MAIN_TO_RUNTIME_MESSAGE_TYPES, ...B1_RUNTIME_TO_MAIN_MESSAGE_TYPES]
const all = [...fixed, B1_UPDATE_RESULT_TYPE].sort()
checkEq('两方向集合 + result 无遗漏无重复覆盖总表', all.join(','), [...B1_UPDATE_MESSAGE_TYPES].sort().join(','))
checkEq('总表恰七值互异', new Set(B1_UPDATE_MESSAGE_TYPES).size, 7)
for (const t of B1_RUNTIME_TO_MAIN_MESSAGE_TYPES) {
  check(`方向集合不相交：${t} 不在 main→runtime 集合`, !B1_MAIN_TO_RUNTIME_MESSAGE_TYPES.includes(t))
}
check('check/download 委托请求在 main→runtime 方向集合', B1_MAIN_TO_RUNTIME_MESSAGE_TYPES.includes(B1_UPDATE_CHECK_REQUEST_TYPE) && B1_MAIN_TO_RUNTIME_MESSAGE_TYPES.includes(B1_UPDATE_DOWNLOAD_REQUEST_TYPE))
check('install 受理凭据在 main→runtime 方向集合（main 受理后回执 runtime）', B1_MAIN_TO_RUNTIME_MESSAGE_TYPES.includes(B1_UPDATE_INSTALL_ACCEPTED_TYPE))
check('install 请求在 runtime→main 方向集合', B1_RUNTIME_TO_MAIN_MESSAGE_TYPES.includes(B1_UPDATE_INSTALL_REQUEST_TYPE))
check('进度事件在 runtime→main 方向集合', B1_RUNTIME_TO_MAIN_MESSAGE_TYPES.includes(B1_UPDATE_PROGRESS_TYPE))
check('代理提示帧在 main→runtime 方向集合（main 推送已解析 proxyUrl）', B1_MAIN_TO_RUNTIME_MESSAGE_TYPES.includes(B1_UPDATE_PROXY_HINT_TYPE))

checkEq('result 方向表：check', B1_RESULT_ACTION_DIRECTIONS.check, 'runtime-to-main')
checkEq('result 方向表：download', B1_RESULT_ACTION_DIRECTIONS.download, 'runtime-to-main')
checkEq('result 方向表：install', B1_RESULT_ACTION_DIRECTIONS.install, 'main-to-runtime')

for (const [type, sample] of LEGAL_SAMPLES) {
  check(`合法消息 ${type} 经专属谓词通过`, TYPE_VALIDATORS.get(type)(sample) === true)
  check(`合法消息 ${type} 经总入口分发通过`, isB1UpdateMessage(sample) === true)
}

check('check 委托请求：force 布尔两态正样例通过（true/false）', isB1UpdateCheckRequest({ type: B1_UPDATE_CHECK_REQUEST_TYPE, force: true }) === true && isB1UpdateCheckRequest({ type: B1_UPDATE_CHECK_REQUEST_TYPE, force: false }) === true)
check('check 委托请求：force + proxyUrl + requestId 组合正样例通过', isB1UpdateCheckRequest({ type: B1_UPDATE_CHECK_REQUEST_TYPE, force: true, proxyUrl: 'http://proxy.test:8080', requestId: 'req-1' }) === true)

for (const action of B1_UPDATE_ACTIONS) {
  const s = successResult(action)
  const f = failureResult(action)
  check(`result 六支：${action}×success 通过`, isB1UpdateResultFrame(s) === true && isB1UpdateMessage(s) === true)
  check(`result 六支：${action}×failure 通过`, isB1UpdateResultFrame(f) === true && isB1UpdateMessage(f) === true)
}
check('check 成功载荷：有新版通过', isB1UpdateCheckResult({ info: { version: '0.14.0' }, rateLimited: false }) === true)
check('check 成功载荷：限额未知三态（info=null + rateLimited=true）通过', isB1UpdateCheckResult({ info: null, rateLimited: true }) === true)
check('install 受理凭据：piOnly 两态均通过', isB1UpdateInstallAccepted({ ...LEGAL_SAMPLES.get(B1_UPDATE_INSTALL_ACCEPTED_TYPE), piOnly: true }) === true)

const NEGATIVES = [
  ['未知 type 拒绝', { type: 'b1.update.frobnicate' }],
  ['未知 type（runtime-ready 同形不在 B1 族）拒绝', { type: 'runtime-ready' }],
  ['缺 type 拒绝', {}],
  ['非对象载荷拒绝', 'b1.update.check'],
  [`${B1_UPDATE_DOWNLOAD_REQUEST_TYPE} 缺 version 拒绝`, { type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE }],
  [`${B1_UPDATE_DOWNLOAD_REQUEST_TYPE} 空 version 拒绝`, { type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '' }],
  [`${B1_UPDATE_PROXY_HINT_TYPE} 空 proxyUrl 拒绝`, { type: B1_UPDATE_PROXY_HINT_TYPE, proxyUrl: '' }],
  [`${B1_UPDATE_CHECK_REQUEST_TYPE} 空 requestId 拒绝`, { type: B1_UPDATE_CHECK_REQUEST_TYPE, requestId: '' }],
  [`${B1_UPDATE_CHECK_REQUEST_TYPE} force 非布尔拒绝`, { type: B1_UPDATE_CHECK_REQUEST_TYPE, force: 'yes' }],
  [`${B1_UPDATE_INSTALL_ACCEPTED_TYPE} 缺 piOnly 拒绝`, { type: B1_UPDATE_INSTALL_ACCEPTED_TYPE, accepted: true, version: '0.14.0' }],
  [`${B1_UPDATE_INSTALL_ACCEPTED_TYPE} accepted 非 true 拒绝`, { type: B1_UPDATE_INSTALL_ACCEPTED_TYPE, accepted: false, version: '0.14.0', piOnly: false }],
  [`${B1_UPDATE_PROGRESS_TYPE} 缺 progress 拒绝`, { type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading' }],
  [`${B1_UPDATE_PROGRESS_TYPE} 非 progress 阶段拒绝`, { type: B1_UPDATE_PROGRESS_TYPE, phase: 'idle', progress: { percent: 1 } }],
  ['result 未知 action 拒绝', { type: B1_UPDATE_RESULT_TYPE, action: 'frobnicate', outcome: 'success', checkResult: null, resultRef: null, error: null }],
  ['result 未知 outcome 拒绝', { type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'pending', checkResult: null, resultRef: null, error: null }],
  ['result success 带 error 拒绝', { ...successResult('download'), error: { message: 'x' } }],
  ['result failure 缺 error 拒绝', { ...failureResult('install'), error: null }],
  ['result failure 空 error message 拒绝', { type: B1_UPDATE_RESULT_TYPE, action: 'install', outcome: 'failure', checkResult: null, resultRef: null, error: { message: '' } }],
  ['result check 空 requestId 拒绝', { ...successResult('check'), requestId: '' }],
  ['check 成功带 resultRef 拒绝', { ...successResult('check'), resultRef: { kind: 'update-result-json', path: '/x' } }],
  ['download 成功带 checkResult 拒绝', { ...successResult('download'), checkResult: { info: null, rateLimited: false } }],
  ['resultRef 未知 kind 拒绝', isB1UpdateResultRef({ kind: 'frobnicate', path: '/x' })],
]
for (const [label, negative] of NEGATIVES) {
  const isBoolean = typeof negative === 'boolean'
  check(`非法消息：${label}`, isBoolean ? negative === false : isB1UpdateMessage(negative) === false)
}

check('check 结果载荷谓词：缺 info/rateLimited 拒绝', isB1UpdateCheckResult({ rateLimited: false }) === false)
check('resultRef 谓词：空路径拒绝', isB1UpdateResultRef({ kind: 'preloaded-json', path: '' }) === false)

const semanticsKeys = Object.keys(UPDATE_CHANNEL_SEMANTICS).sort().join(',')
checkEq('UPDATE_CHANNEL_SEMANTICS 三键在位', semanticsKeys, 'b1Channel,ipcPlane,wsDomain')
check('wsDomain 语义含 WS 域分工锚（升级所连 app / 服务端）', UPDATE_CHANNEL_SEMANTICS.wsDomain.includes('WS update 域') && UPDATE_CHANNEL_SEMANTICS.wsDomain.includes('升级所连 app'))
check('ipcPlane 语义含 remote 态本机升级锚', UPDATE_CHANNEL_SEMANTICS.ipcPlane.includes('remote 态本机升级'))
check('b1Channel 语义含 B1 通道与契约 SSOT 锚', UPDATE_CHANNEL_SEMANTICS.b1Channel.includes('B1 Node IPC') && UPDATE_CHANNEL_SEMANTICS.b1Channel.includes('update-b1-ipc.ts'))

const ipcChannelsSource = read('packages/shared/src/ipc-channels.ts')
check('UPDATE_CHANNEL_SEMANTICS 定义在 ipc-channels.ts（通道分工语义代码单源在位）', ipcChannelsSource.includes('export const UPDATE_CHANNEL_SEMANTICS'))
check('update:* 通道族清单未被收缩（update:check/update:download/update:install/update:progress/update:error 在场）', ['export const UPDATE_CHECK', 'export const UPDATE_DOWNLOAD', 'export const UPDATE_INSTALL', 'export const UPDATE_PROGRESS', 'export const UPDATE_ERROR'].every((line) => ipcChannelsSource.includes(line)))

const processControlSource = read('apps/electron/main/supervisor/process-control.ts')
check('B1 通道载体先例：spawn stdio 第 4 项 ipc 在场', processControlSource.includes("stdio: ['pipe', 'pipe', 'pipe', 'ipc']"))
check('B1 通道载体先例：child.on(message) 受理点在场', processControlSource.includes("child.on('message'"))
check('B1 通道载体先例：runtime-ready 单类型透传语义保持', processControlSource.includes("'runtime-ready'"))

const runtimeIndexSource = read('packages/runtime/src/index.ts')
check('runtime→main 发送端先例：process.send runtime-ready 在场', runtimeIndexSource.includes("process.send?.({ type: 'runtime-ready' })"))

finish()
