import fs from 'node:fs'
import path from 'node:path'
import { check, checkEq, read, exists, walk, stripComments, repoRoot, finish } from './_assert.mjs'
import { cases } from '../tests.mjs'

const WS_FRAME_LITERALS = [
  'update.status',
  'update.check',
  'update.download',
  'update.install',
  'update.progress',
  'update.error',
]
const B1_MESSAGE_LITERALS = [
  'b1.update.check',
  'b1.update.download',
  'b1.update.install',
  'b1.update.install.accepted',
  'b1.update.result',
  'b1.update.progress',
  'b1.update.proxy',
]
const SCAN_LITERALS = [...WS_FRAME_LITERALS, ...B1_MESSAGE_LITERALS]
const SCAN_ROOTS = ['packages/shared/src', 'packages/runtime/src', 'packages/core/src', 'apps/electron/main']
const SSOT_FILES = new Set([
  'packages/shared/src/update-domain.ts',
  'packages/shared/src/update-b1-ipc.ts',
  'packages/shared/src/protocol.ts',
])
const PROBE_FAMILIES = [
  'shared-update-contract-',
  'runtime-update-',
  'b1-install-',
  'desktop-update-',
  'mobile-update-',
  'trunk-',
  'integration-',
]

function extractArrayConst(source, declRe) {
  const m = declRe.exec(source)
  if (!m) return null
  const constLiterals = new Map(
    [...source.matchAll(/([A-Z][A-Z0-9_]*)\s*=\s*['"]([^'"]+)['"]/g)].map((x) => [x[1], x[2]]),
  )
  return [...m[1].matchAll(/(['"])([^'"]+)\1|\b([A-Z][A-Z0-9_]*)\b/g)]
    .map((x) => x[2] ?? constLiterals.get(x[3]))
    .filter((v) => typeof v === 'string')
}

function jsonOf(list) {
  return JSON.stringify(list)
}

console.log('== C-INTG-2 update 域出口集成冒烟与契约单源核对 ==')

const serverSrc = stripComments(read('packages/runtime/src/transport/server.ts'))
const handlerSrc = stripComments(read('packages/runtime/src/transport/update-message-handler.ts'))
const sharedSrc = stripComments(read('packages/shared/src/update-domain.ts'))
const b1SharedSrc = stripComments(read('packages/shared/src/update-b1-ipc.ts'))

console.log('-- ① server.ts 装配注册与广播通道 --')
check(
  'server.ts import UpdateMessageHandler',
  serverSrc.includes("import { UpdateMessageHandler } from './update-message-handler.js'"),
)
check('server.ts 装配 new UpdateMessageHandler', serverSrc.includes('new UpdateMessageHandler('))
check('server.ts import 广播常量自 @taiji/shared', /import\s*\{[^}]*UPDATE_PROGRESS_FRAME_TYPE[^}]*UPDATE_ERROR_FRAME_TYPE[^}]*\}\s*from\s*'@taiji\/shared'/.test(serverSrc))
check('server.ts progress 广播帧出站', serverSrc.includes('type: UPDATE_PROGRESS_FRAME_TYPE'))
check('server.ts error 广播帧出站', serverSrc.includes('type: UPDATE_ERROR_FRAME_TYPE'))
const routeCoverage = stripComments(read('packages/runtime/test/route-coverage.test.ts'))
check('route-coverage 门禁登记 UpdateMessageHandler（4 RPC 路由可达机器门禁）', routeCoverage.includes('new UpdateMessageHandler(minimalCtx()).handles'))

const sharedClientFrames = extractArrayConst(sharedSrc, /UPDATE_CLIENT_FRAME_TYPES\s*=\s*\[([^\]]*)\]/)
const sharedServerFrames = extractArrayConst(sharedSrc, /UPDATE_SERVER_FRAME_TYPES\s*=\s*\[([^\]]*)\]/)
const handlerHandles = extractArrayConst(handlerSrc, /handles:\s*ClientMessageType\[\]\s*=\s*\[([^\]]*)\]/)
checkEq('shared 客户端帧 = 4 RPC', jsonOf(sharedClientFrames), jsonOf(WS_FRAME_LITERALS.slice(0, 4)))
checkEq('shared 服务端广播帧 = progress/error', jsonOf(sharedServerFrames), jsonOf(WS_FRAME_LITERALS.slice(4)))
checkEq('handler.handles 与 shared 单源等值（4 RPC 路由可达静态保证）', jsonOf(handlerHandles), jsonOf(sharedClientFrames))
for (const lit of WS_FRAME_LITERALS.slice(0, 4)) {
  check(`handler switch 分派 ${lit}`, handlerSrc.includes(`case '${lit}'`))
}

console.log('-- ② 跨进程契约单源（三端 import + 无跨域字面量复制） --')
const coreSrc = stripComments(read('packages/core/src/transport/api/domains/update.ts'))
for (const c of ['UPDATE_STATUS_FRAME_TYPE', 'UPDATE_CHECK_FRAME_TYPE', 'UPDATE_DOWNLOAD_FRAME_TYPE', 'UPDATE_INSTALL_FRAME_TYPE', 'UPDATE_PROGRESS_FRAME_TYPE', 'UPDATE_ERROR_FRAME_TYPE']) {
  check(`core api update 域 import ${c}`, coreSrc.includes(c) && coreSrc.includes("'@taiji/shared'"))
}
const b1BridgeSrc = stripComments(read('packages/runtime/src/services/update/b1-bridge.ts'))
for (const c of ['B1_UPDATE_DOWNLOAD_REQUEST_TYPE', 'B1_UPDATE_INSTALL_REQUEST_TYPE', 'B1_UPDATE_PROGRESS_TYPE', 'B1_UPDATE_RESULT_TYPE']) {
  check(`runtime b1-bridge import ${c}`, b1BridgeSrc.includes(c) && b1BridgeSrc.includes("'@taiji/shared'"))
}
check('runtime b1-bridge 受理 check 委托守卫 isB1UpdateCheckRequest', b1BridgeSrc.includes('isB1UpdateCheckRequest'))
const mainB1Src = stripComments(read('apps/electron/main/update/b1-ipc.ts'))
check('main b1-ipc import B1_UPDATE_RESULT_TYPE 自 @taiji/shared', mainB1Src.includes('B1_UPDATE_RESULT_TYPE') && mainB1Src.includes("'@taiji/shared'"))

const b1All = extractArrayConst(b1SharedSrc, /B1_UPDATE_MESSAGE_TYPES\s*=\s*\[([^\]]*)\]/)
const b1MainToRuntime = extractArrayConst(b1SharedSrc, /B1_MAIN_TO_RUNTIME_MESSAGE_TYPES\s*=\s*\[([^\]]*)\]/)
const b1RuntimeToMain = extractArrayConst(b1SharedSrc, /B1_RUNTIME_TO_MAIN_MESSAGE_TYPES\s*=\s*\[([^\]]*)\]/)
checkEq('B1 消息族 = 6 型单源', jsonOf(b1All), jsonOf(B1_MESSAGE_LITERALS))
const directionMembers = [...b1MainToRuntime, ...b1RuntimeToMain]
check('B1 方向表成员均属消息族单源', directionMembers.every((t) => b1All.includes(t)), directionMembers.filter((t) => !b1All.includes(t)).join('; '))

const violations = []
for (const relDir of SCAN_ROOTS) {
  for (const file of walk(relDir, ['.ts', '.tsx'])) {
    if (SSOT_FILES.has(file)) continue
    const inDomainSurface = file.includes('update')
    const src = stripComments(fs.readFileSync(path.join(repoRoot, file), 'utf8'))
    const lines = src.split('\n')
    for (let i = 0; i < lines.length; i++) {
      for (const lit of SCAN_LITERALS) {
        const re = new RegExp(`['"\`]${lit.replaceAll('.', '\\.')}['"\`]`)
        if (re.test(lines[i]) && !inDomainSurface) violations.push(`${file}:${i + 1} ${lit}`)
      }
    }
  }
}
check('update 域帧/消息字面量仅在 shared 单源与 update 域自身文件（跨域泄漏 = 0）', violations.length === 0, violations.slice(0, 10).join('; '))

console.log('-- ③ l6 前缀认领全域核对 --')
const registered = []
for (const c of cases) {
  const m = /^node spec\/probes\/([\w.-]+\.mjs)$/.exec(typeof c.命令 === 'string' ? c.命令 : '')
  if (m) registered.push({ caseId: c.id, file: m[1] })
}
checkEq('tests.mjs spec/probes 命令行数 = 16', registered.length, 16)
const onDisk = new Set(fs.readdirSync(path.join(repoRoot, 'spec/probes')).filter((f) => f.endsWith('.mjs')))
for (const r of registered) {
  const family = PROBE_FAMILIES.find((f) => r.file.startsWith(f))
  check(`probe ${r.file}（case ${r.caseId}）落七族前缀`, family !== undefined)
  if (family === 'trunk-') {
    console.log(`  · 标注 ${r.file}（case ${r.caseId}）→ trunk-* 归 L7 落地，本节点不断言在场`)
    continue
  }
  check(`probe ${r.file}（case ${r.caseId}）在场`, exists(`spec/probes/${r.file}`))
}
const unregistered = [...onDisk].filter((f) => !registered.some((r) => r.file === f)).sort()
for (const f of unregistered) {
  console.log(`  · 标注 非本交付 tests.mjs 注册（前交付遗留/测试壳助手）: spec/probes/${f}`)
}

finish()
process.exit(0)
