#!/usr/bin/env node
/**
 * T21 探针：mobile-renderer 热路径增量（frontend-incremental-impl 验收 T21，M1/M2；G4/F22）。
 *
 * ★ 现行验收路由 = 包内 spec 直驱（2026-12-13 验收运行，头部记录）★
 * 桌面壳无 mobile 窗口；ssrLoadModule 路由在 SSR 下拉 markdown 链炸
 * （__vite_ssr_import_0__.default.addHook is not a function，markdown-it 的 hook API
 * 在 SSR 无 DOM 环境不可用），本探针不再自建子进程直驱。现行口径 = 跑包自身测试环境的
 * 既有 spec（真实 happy-dom 组件挂载）：
 *
 *   cd packages/mobile-renderer && npx vitest run \
 *     src/__tests__/mobile-message-stream-incremental.test.ts \
 *     src/__tests__/mobile-warm-path-incremental.test.ts --reporter=json
 *
 * 标记映射（全绿 ⇒ 三标记齐出、exit 0）：
 *   - MOBILE_TURN_IDENTITY ⇐ M1「…前 N-1 MessageTurn 引用 100% 恒等」（流式 delta 帧序列）
 *   - KEEP_MOUNTED_STABLE ⇐ M2「keep-mounted 下标稳定器…同一数组引用」
 *   - MOBILE_HISTORICAL_RERENDER_0 ⇐ 组件级「:data 前 N-1 turn 引用跨帧恒等」——
 *     代理论证：renderItems 中前 N-1 个 MessageTurn 对象引用跨帧恒等（M1 已断言）⟹
 *     Vue 运行时 shouldUpdateComponent 对该 props（:turn 引用不变 + 无响应式依赖变化）
 *     判定 skipPatch（n1 === n2 或 props 浅等）⟹ 历史 Turn 子组件不重渲染，其 render
 *     调用数保持首帧值（组件级用例同时断言流式文本正常上屏，排除「整树不更新」假绿）。
 *
 * ★ 以下为原探针直驱口径（CDP 页面目标恰为 mobile shell 时的备用路由）★
 * dev 实例是桌面壳（vite 只伺服 packages/renderer）；mobile-renderer 虽有独立 vite dev
 * 入口（packages/mobile-renderer/index.html + `vite` script），但常规验收装配不起它——
 * 本探针默认降级为「tsx 子进程纯函数直驱」：真实 Vue runtime headless mount（happy-dom
 * 供 DOM）+ 真实 toRenderItemsIncremental / createTurnRenderCache /
 * createKeepMountedStabilizer（经 Vite ssrLoadModule 加载，后两者来自
 * MobileMessageStream.vue 普通 <script> 块的具名导出）+ 契约镜像 mini 组件计数渲染。
 * 不 mount MobileMessageStream 全组件的原因：virtua mock / i18n / ChatViewDeps 注入链
 * 与 shell ws 装配超出纯函数口径；镜像组件只复刻「:data = renderItems、逐 turn 子组件」
 * 的被测契约面，帧驱动形态参照 mobile-message-stream-incremental.test.ts 的
 * applyDeltaFrame（尾部不可变替换，历史消息引用 === 保持）。
 *
 * 若 CDP 页面目标恰好是 mobile shell（URL 含 /mobile/ 的 dev 入口被显式拉起），自动切
 * CDP 路由在页内直驱同一断言源。
 *
 * 三断言（600 消息 100 帧）：
 *   ① renderItems 前 N-1 个 MessageTurn 引用 === 跨帧不变（toRenderItemsIncremental 尾部
 *      快路径命中）→ MOBILE_TURN_IDENTITY；
 *   ② keepMountedIndexes（createKeepMountedStabilizer.next）流式期间同一数组引用 →
 *      KEEP_MOUNTED_STABLE；
 *   ③ 历史 Turn（镜像计数组件，真实 Vue 渲染树内）re-render 0 次（props 引用不变的结构性
 *      bail-out → render 调用数恒 1）→ MOBILE_HISTORICAL_RERENDER_0。
 *
 * 预期 stdout 标记（逐字）：MOBILE_TURN_IDENTITY + KEEP_MOUNTED_STABLE +
 * MOBILE_HISTORICAL_RERENDER_0；exit 0/1/3（3 = 拒绝弃测）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  connectRendererCdp,
  evaluatePage,
  parseFlags,
  resolveDevInstance,
} from './lib/harness.mjs'

function usage () {
  console.log(`用法：node scripts/perf-probes/mobile-stream-identity.mjs --repo <worktree根> [选项]

必选：
  --repo <dir>            worktree 根
选项：
  --messages <n>          会话消息规模（缺省 600）
  --frames <n>            delta 帧数（缺省 100）
  --cdp-port / --data-dir CDP 路由实例参数（页面目标含 /mobile/ 时用；否则子进程路由）
  --timeout <ms>          总等待预算（缺省 180000 = acceptance T21 超时）
  --help                  本说明

预期标记：MOBILE_TURN_IDENTITY / KEEP_MOUNTED_STABLE / MOBILE_HISTORICAL_RERENDER_0；
exit 0=PASS 1=FAIL 3=拒绝弃测`)
}

// ── 断言源（CDP / 子进程两路由共用；__N__/__FRAMES__ 由路由替换）────────────────
// 绑定约定：coreChat = core domain/chat（toRenderItemsIncremental/createTurnRenderCache）、
// stream = MobileMessageStream.vue 具名导出（createKeepMountedStabilizer）、
// vue = { createApp, h, ref, nextTick }。
const DRIVER_BODY = `
  const N = __N__
  const FRAMES = __FRAMES__
  const { toRenderItemsIncremental, createTurnRenderCache } = coreChat
  const { createKeepMountedStabilizer } = stream
  const { createApp, h, ref, nextTick } = vue

  const T0 = 1_700_000_000_000
  const userMsg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], status: 'complete', timestamp: T0 })
  const assistantMsg = (id, content, status) => ({ id, role: 'assistant', content, status, timestamp: T0 })
  const applyDeltaFrame = (msgs, content) => {
    const last = msgs[msgs.length - 1]
    return msgs.slice(0, -1).concat([{ ...last, content }])
  }
  const turnKey = (turn) => String(turn.index ?? turn.stableId ?? turn.id ?? '?')

  // 600 消息基线：300 轮问答 + 末条 streaming assistant（历史引用在流式期间恒共享）
  const messagesSource = []
  for (let i = 0; i < Math.floor(N / 2); i++) {
    messagesSource.push(userMsg('u' + i, '第' + i + '问'))
    messagesSource.push(assistantMsg('a' + i, '答' + i, i === Math.floor(N / 2) - 1 ? 'streaming' : 'complete'))
  }

  // 历史 Turn 计数组件（真实渲染树内：render 调用数 > 1 = 该 turn 发生重渲染）
  const renderCalls = Object.create(null)
  const TurnCounter = {
    name: 'TurnCounter',
    props: { turn: { type: Object, required: true } },
    setup(props) {
      const key = turnKey(props.turn)
      renderCalls[key] = renderCalls[key] || 0
      return () => { renderCalls[key] += 1; return h('div', { class: 'mock-turn' }, key) }
    },
  }

  const messages = ref(messagesSource)
  const itemsRef = ref([])
  const App = {
    name: 'MirrorStream',
    setup() {
      // 契约镜像：:data = renderItems、turn 项 → 子组件（key = turn 稳定身份）
      return () => h('div', {}, itemsRef.value.map((it) => (
        it.kind === 'turn' ? h(TurnCounter, { key: turnKey(it.turn), turn: it.turn }) : h('div', { class: 'mock-sys' }, 'sys')
      )))
    },
  }
  const container = typeof document !== 'undefined' && document.createElement ? document.createElement('div') : null
  const app = createApp(App)
  if (container) app.mount(container)

  // 帧推进：每帧 = 尾部不可变替换 → 增量投影 → 渲染树消费 → nextTick 落渲染
  const turnRefsByFrame = []
  const keepMountedRefs = new Set()
  const cache = createTurnRenderCache()
  const stabilizer = createKeepMountedStabilizer()
  for (let f = 0; f < FRAMES; f++) {
    messages.value = applyDeltaFrame(messages.value, 'delta ' + f)
    const items = toRenderItemsIncremental(messages.value, false, cache, true)
    itemsRef.value = items
    turnRefsByFrame.push(items.filter((it) => it.kind === 'turn').map((it) => it.turn))
    keepMountedRefs.add(stabilizer.next(items))
    await nextTick()
  }

  // ① 前 N-1 turn 引用跨帧恒等（历史 turn 对象复用）
  const lastTurns = turnRefsByFrame[turnRefsByFrame.length - 1]
  const historicCount = lastTurns.length - 1
  let identityViolations = 0
  for (let t = 0; t < historicCount; t++) {
    for (let f = 1; f < turnRefsByFrame.length; f++) {
      if (turnRefsByFrame[f][t] !== turnRefsByFrame[0][t]) { identityViolations += 1; break }
    }
  }
  // ② keepMounted 数组引用稳定（streaming 轮下标恒末位 → 流式期间同一引用）
  const kmIdentityKept = keepMountedRefs.size === 1
  // ③ 历史 turn 计数组件 render 调用数恒 1（排除末位 streaming turn——它每帧换引用）
  const streamingKey = turnKey(lastTurns[lastTurns.length - 1])
  let historicalRerenders = 0
  for (const [key, calls] of Object.entries(renderCalls)) {
    if (key === streamingKey) continue
    if (calls > 1) historicalRerenders += 1
  }

  const out = {
    turns: lastTurns.length,
    historicCount,
    identityViolations,
    keepMountedDistinctRefs: keepMountedRefs.size,
    kmIdentityKept,
    historicalRerenders,
  }
  if (container) app.unmount()
  return out
`

/** 子进程 driver：vite ssrLoadModule 加载 .vue 具名导出 + happy-dom 全局 + vue/runtime。 */
function writeSubprocessDriver (repoRoot, n, frames) {
  const body = DRIVER_BODY.replace('__N__', String(n)).replace('__FRAMES__', String(frames))
  // SFC 的普通 <script> 块（W1-G5 具名导出）抽成独立 .ts 交 vite 加载，不经 ssrLoadModule(.vue)：
  // vite 8.1.3 + plugin-vue 6.0.7 的 ssrLoadModule 对 .vue 的 ?vue&type=script 子请求会 cache miss
  // 并把编译后产物回灌当 SFC 再 parse（2026-12-14 实测，mobile 包全部 .vue 同炸，与本次改动无关）；
  // 本探针只消费纯 TS 具名导出，模板/样式不需要编译。
  const sfcSrc = fs.readFileSync(path.resolve(repoRoot, 'packages/mobile-renderer/src/views/MobileMessageStream.vue'), 'utf8')
  const normalScript = /^<script lang="ts">([\s\S]*?)<\/script>/.exec(sfcSrc)
  if (!normalScript) throw new Error('MobileMessageStream.vue 无普通 <script lang="ts"> 块（W1-G5 具名导出载体）')
  const source = `import { createServer } from 'vite'
import { Window } from 'happy-dom'
import fs from 'node:fs'
import path from 'node:path'

const win = new Window({ url: 'http://localhost/' })
// Node ≥21 的 globalThis.navigator 是 getter-only 内置（--experimental-global-navigator 已默认），
// 直接赋值 TypeError——统一用 defineProperty 强制覆盖，其余全局同样走 define 保一致。
const define = (key, value) => Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
define('window', win)
define('document', win.document)
define('navigator', win.navigator)
define('requestAnimationFrame', (cb) => setTimeout(() => cb(Date.now()), 16))
define('cancelAnimationFrame', (id) => clearTimeout(id))
define('HTMLElement', win.HTMLElement)
define('Element', win.Element)
define('SVGElement', win.SVGElement)
define('MutationObserver', win.MutationObserver)
define('customElements', win.customElements)

const server = await createServer({
  root: ${JSON.stringify(path.resolve(repoRoot, 'packages/mobile-renderer'))},
  logLevel: 'silent',
  server: { middlewareMode: true, hmr: false },
  plugins: [(await import('@vitejs/plugin-vue')).default()],
  optimizeDeps: { noDiscovery: true },
})
try {
  const coreChat = await server.ssrLoadModule('@taiji/core/domain/chat')
  // vue 走 Node 原生 import，不经 ssrLoadModule：hoisted 布局下 vue 的 ESM 入口 index.mjs 只是
  // 重导出 CJS 的 index.js，vite 8 SSR 内联评估会炸「module is not defined」（2026-12-14 实测）。
  const vueMod = await import('vue')
  const stream = await server.ssrLoadModule(path.join(path.dirname(new URL(import.meta.url).pathname), 'msm-helpers.ts'))
  const vue = { createApp: vueMod.createApp, h: vueMod.h, ref: vueMod.ref, nextTick: vueMod.nextTick }
  const out = await (async () => {
${body}
  })()
  console.log('DRIVER_JSON=' + JSON.stringify(out))
} finally {
  await server.close()
}
`
  // driver 必须落在仓内（包目录）：Node ESM 裸说明符解析是「文件相对」而非 cwd 相对——
  // 写到 os.tmpdir() 会让 vite / happy-dom / @vitejs/plugin-vue 全部 ERR_MODULE_NOT_FOUND。
  const dir = fs.mkdtempSync(path.join(path.resolve(repoRoot, 'packages/mobile-renderer'), '.probe-tmp-'))
  const file = path.join(dir, 'driver.mjs')
  fs.writeFileSync(file, source)
  const helperFile = path.join(dir, 'msm-helpers.ts')
  fs.writeFileSync(helperFile, normalScript[1])
  return { file, dir, helperFile }
}

function runSubprocessRoute (repoRoot, n, frames, timeoutMs) {
  const { file, dir } = writeSubprocessDriver(repoRoot, n, frames)
  try {
    // cwd = packages/mobile-renderer：vite root / 插件解析（@vitejs/plugin-vue、happy-dom
    // 是该包 devDependencies）与 mobile tsconfig 路径别名同源
    const cwd = path.resolve(repoRoot, 'packages/mobile-renderer')
    const r = spawnSync('node', ['--import', 'tsx', file], { encoding: 'utf8', timeout: timeoutMs, cwd })
    if (r.status !== 0) {
      return { error: `tsx driver exit=${r.status}: ${(r.stderr || r.stdout || '').slice(-500)}` }
    }
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('DRIVER_JSON=')) ?? ''
    try { return JSON.parse(line.slice('DRIVER_JSON='.length)) } catch { return { error: `driver 输出非 JSON: ${line.slice(0, 200)}` } }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** CDP 路由（仅页面目标本身就是 mobile shell 时）：/@fs import 同一断言源。 */
function cdpDriverSource (repoRoot, n, frames) {
  const root = path.resolve(repoRoot)
  const body = DRIVER_BODY.replace('__N__', String(n)).replace('__FRAMES__', String(frames))
  return `(async () => {
  const coreChat = await import('/@fs${root}/packages/core/src/domain/chat/message-turns.ts')
  // 页内动态 import 不经 vite 改写，裸说明符不可解析——裸 id 走 /@id/ 前缀（deps 预打包
  // 入口），旧形态回退预打包 URL
  const vue = await import('/@id/vue').catch(() => import('/node_modules/.vite/deps/vue.js'))
  const stream = await import('/@fs${root}/packages/mobile-renderer/src/views/MobileMessageStream.vue')
  try {
${body}
  } catch (e) {
    return { error: (e && e.message) || String(e) }
  }
})()`
}

function judge (out, n) {
  if (!out || out.error) return { ok: false, line: `MOBILE_STREAM_FAIL ${out?.error ?? 'no result'}` }
  if (out.turns < 2) return { ok: false, line: `MOBILE_STREAM_FAIL turns=${out.turns} < 2（消息规模不足）` }
  const results = []
  let ok = true
  if (out.identityViolations === 0 && out.historicCount >= Math.floor(n / 2) - 2) results.push('MOBILE_TURN_IDENTITY')
  else { results.push(`MOBILE_TURN_IDENTITY_FAIL violations=${out.identityViolations} historic=${out.historicCount}`); ok = false }
  if (out.kmIdentityKept) results.push('KEEP_MOUNTED_STABLE')
  else { results.push(`KEEP_MOUNTED_FAIL distinctRefs=${out.keepMountedDistinctRefs}`); ok = false }
  if (out.historicalRerenders === 0) results.push('MOBILE_HISTORICAL_RERENDER_0')
  else { results.push(`MOBILE_HISTORICAL_RERENDER_FAIL rerenderedTurns=${out.historicalRerenders}`); ok = false }
  return { ok, line: results.join('\n') }
}

function parseCliOptions () {
  const flags = parseFlags()
  if (flags.help || flags.h) { usage(); process.exit(0) }
  const repo = String(flags.repo ?? '')
  if (!repo) { usage(); process.exit(2) }
  return {
    flags,
    repo,
    n: Number(flags.messages ?? 600),
    frames: Number(flags.frames ?? 100),
    timeoutMs: Number(flags.timeout ?? 180_000),
    startedAt: Date.now(),
  }
}

/** CDP 路由（仅页面目标本身就是 mobile shell 时）：显式传了实例参数才尝试；
 *  不可用/非 mobile shell 时返回 out=null，由调用方走 tsx 子进程路由。 */
async function tryCdpRoute ({ repo, flags, n, frames }) {
  if (!flags['cdp-port'] && !flags['data-dir']) return { out: null, route: 'tsx-subprocess' }
  try {
    const inst = resolveDevInstance(repo, { dataDir: flags['data-dir'], cdpPort: flags['cdp-port'] })
    const cdp = await connectRendererCdp(inst.cdpPort)
    const url = await evaluatePage(cdp, 'location.href')
    let out = null
    let route = 'tsx-subprocess'
    if (String(url).includes('/mobile')) {
      out = await evaluatePage(cdp, cdpDriverSource(repo, n, frames))
      route = 'cdp'
    } else {
      console.log(`[probe] CDP 页面非 mobile shell（${String(url).slice(0, 60)}）——桌面壳无 mobile 窗口，走子进程纯函数直驱`)
    }
    cdp.close()
    return { out, route }
  } catch (e) {
    console.log(`[probe] CDP 路由不可用（${e.message}）——走子进程纯函数直驱`)
    return { out: null, route: 'tsx-subprocess' }
  }
}

async function main () {
  const { flags, repo, n, frames, timeoutMs, startedAt } = parseCliOptions()
  const cdpRoute = await tryCdpRoute({ repo, flags, n, frames })
  let out = cdpRoute.out
  const route = cdpRoute.route

  if (!out) {
    console.log('[probe] route: tsx subprocess（vite ssrLoadModule + happy-dom headless mount，口径见头注释）')
    out = runSubprocessRoute(repo, n, frames, Math.max(60_000, timeoutMs - (Date.now() - startedAt)))
  }

  const j = judge(out, n)
  console.log(`[probe] route=${route} turns=${out?.turns ?? '?'} historic=${out?.historicCount ?? '?'} kmDistinctRefs=${out?.keepMountedDistinctRefs ?? '?'}`)
  console.log(j.line)
  if (!j.ok) process.exit(1)
  console.log(`RESULT mobile-stream-identity PASS messages=${n} frames=${frames} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
}

main().catch((e) => { console.error(`[probe] ${e.stack ?? e.message}`); process.exit(1) })
