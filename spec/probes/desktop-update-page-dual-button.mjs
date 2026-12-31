import { register } from 'tsx/esm/api'
register()

import { register as registerHook } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { transform as esbuildTransform } from 'esbuild'
import { parse, compileScript } from 'vue/compiler-sfc'
import { check, checkEq, finish, repoRoot } from './_assert.mjs'

const stubUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`

const RENDER_COMPONENT = (tag, names = []) =>
  `import { h } from 'vue'\n` +
  `const C = { setup(_, { slots, attrs }) { return () => h('${tag}', attrs, slots.default?.()) } }\n` +
  `${names.map((n) => `export const ${n} = C`).join('\n')}\n` +
  `export default C\n`

const SELECT_STUB = `import { h } from 'vue'
export const Select = { setup(_, { slots, attrs }) { return () => h('div', attrs, slots.default?.()) } }
export const SelectTrigger = { setup(_, { slots, attrs }) { return () => h('button', attrs, slots.default?.()) } }
export const SelectValue = { setup() { return () => null } }
export const SelectContent = { setup(_, { slots }) { return () => h('div', slots.default?.()) } }
export const SelectItem = { setup(_, { slots }) { return () => h('div', slots.default?.()) } }
`

const STUBS = {
  '@/i18n': stubUrl("export const getLocale = () => 'zh-CN'; export default { global: { t: (key) => key } }"),
  'vue-i18n': stubUrl(
    'export const useI18n = () => ({ t: (key, params) => (params ? key + ":" + JSON.stringify(params) : key) })',
  ),
  '@/composables/useToast': stubUrl(
    'export const useToast = () => ({ info: () => {}, warning: () => {}, error: () => {}, success: () => {} })',
  ),
  '@/lib/ipc': stubUrl(
    'export const getCompatibleRestartCapability = async () => ({ keepsPiAlive: true });' +
      'export const openExternal = async () => {}',
  ),
  '@/api/domains/settings': stubUrl(
    'const progressCbs = new Set();' +
      'export const getProxyConfig = async () => ({ mode: "system", httpProxy: "", httpsProxy: "" });' +
      'export const setProxyConfig = async () => {};' +
      'export const testProxy = async () => ({ success: true });' +
      'export const getUpdateSettings = async () => ({ preDownload: false, autoUpdate: false });' +
      'export const setUpdateSettings = async () => {};' +
      'export const getDataDir = async () => "~/.taiji-dev";' +
      'export const openUpdateManualDir = async () => ({ success: true });' +
      'export const checkForUpdate = async () => ({ info: null, rateLimited: false });' +
      'export const updateDownload = async () => ({ downloaded: true });' +
      'export const updateInstall = async () => ({ triggerRestart: true });' +
      'export const getPreloaded = async () => globalThis.__probePreloaded ? globalThis.__probePreloaded() : null;' +
      'export const getPendingUpdate = async () => null;' +
      'export const getLaunchResult = async () => null;' +
      'export const onUpdateProgress = (cb) => { progressCbs.add(cb); return () => progressCbs.delete(cb) };' +
      'export const onUpdateError = () => () => {};' +
      'export const fireProgress = (p) => { for (const cb of progressCbs) cb(p) }',
  ),
  '@/stores/remote-link': stubUrl('export const useRemoteLinkStore = () => ({ status: { phase: "idle" }, ensureSubscribed: () => {} })'),
  '@/composables/features/settings/use-app-update-ws': stubUrl(
    "import { computed } from 'vue';" +
      'export const readRemoteRouteState = () => globalThis.__probeRouteState();' +
      'export const useRemoteActive = () => computed(() => globalThis.__probeRouteState().remoteActive);' +
      'export const createCoreApiWsChannel = () => undefined;',
  ),
  '@/composables/features/settings/useAppUpdate': stubUrl(
    'export const useAppUpdate = () => { const c = globalThis.__probeUpdateController(); c.subscribeProgress?.(); return c };' +
      'export const createAppUpdateController = () => { throw new Error("probe stub: import the real module via its relative path") }',
  ),
  pinia: stubUrl('export const getActivePinia = () => undefined'),
  '@taiji/core': stubUrl('export const toErrorMessage = (e) => (e instanceof Error ? e.message : String(e))'),
  '@taiji/ui/features/chat/markdown': stubUrl('export const renderMarkdown = async () => "<p>x</p>"'),
  '@taiji/ui/features/settings': stubUrl(RENDER_COMPONENT('div', ['GroupCard'])),
  '@/components/ui/button': stubUrl(RENDER_COMPONENT('button', ['Button'])),
  '@/components/ui/input': stubUrl(RENDER_COMPONENT('input', ['Input'])),
  '@/components/ui/switch': stubUrl(RENDER_COMPONENT('button', ['Switch'])),
  '@/components/ui/select': stubUrl(SELECT_STUB),
  '@/components/ui/dialog': stubUrl(RENDER_COMPONENT('div', ['Dialog', 'DialogContent', 'DialogDescription', 'DialogHeader', 'DialogTitle'])),
  '@/components/ui/collapsible': stubUrl(RENDER_COMPONENT('div', ['Collapsible', 'CollapsibleTrigger', 'CollapsibleContent'])),
  '@taiji/core/transport/api/domains/update': stubUrl(
    'const state = { getStatusCalls: 0, currentVersion: "2.3.4" };' +
      'const snap = (phase, extra = {}) => ({ phase, currentVersion: state.currentVersion, latestRelease: null, preloadedVersion: null, rateLimited: false, error: null, ...extra });' +
      'export const getStatus = async () => { state.getStatusCalls++; return snap("idle") };' +
      'export const check = async () => snap("idle");' +
      'export const download = async () => ({ accepted: true, version: "x" });' +
      'export const install = async () => ({ accepted: true, version: "x" });' +
      'export const onProgress = () => () => {};' +
      'export const onError = () => () => {};' +
      'export const onReceipt = () => () => {}',
  ),
}

const outDir = path.join(repoRoot, 'packages/renderer/node_modules/.cache/desktop-update-page-dual-button')
fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

const compiledVueUrls = new Map()
let compiledSeq = 0

/** 相对 .vue 依赖 → 递归编译产物路径。 */
async function resolveRelativeVueDep(spec, filePath) {
  const depPath = path.resolve(path.dirname(filePath), spec)
  return compileVue(depPath)
}

/** @taiji/core/* → core src 真实文件（.ts 优先，缺目录入口回退 index.ts）。 */
function resolveCoreDep(spec, filePath) {
  const base = path.join(repoRoot, 'packages/core/src', spec.slice('@taiji/core/'.length))
  const candidate = fs.existsSync(`${base}.ts`) ? `${base}.ts` : path.join(base, 'index.ts')
  if (!fs.existsSync(candidate)) throw new Error(`unresolved core import in ${filePath}: ${spec}`)
  return candidate
}

/** @/ 别名 → renderer src 候选序（.vue 命中取编译产物，其余取磁盘路径）；全落空报错。 */
async function resolveAliasDep(spec, filePath) {
  const base = path.join(repoRoot, 'packages/renderer/src', spec.slice(2))
  for (const candidate of [`${base}.vue`, `${base}.ts`, path.join(base, 'index.vue'), path.join(base, 'index.ts')]) {
    if (!fs.existsSync(candidate)) continue
    return candidate.endsWith('.vue') ? await compileVue(candidate) : candidate
  }
  throw new Error(`unresolved alias import in ${filePath}: ${spec}`)
}

/** 单条 import 说明符 → 重写目标；null = 保持原样（STUBS 命中或非白名单前缀）。 */
async function rewriteTargetFor(spec, filePath) {
  if (spec.startsWith('.') && spec.endsWith('.vue')) return resolveRelativeVueDep(spec, filePath)
  if (spec === '@taiji/shared') return path.join(repoRoot, 'packages/shared/src/index.ts')
  if (spec.startsWith('@taiji/core/') && !Object.prototype.hasOwnProperty.call(STUBS, spec)) return resolveCoreDep(spec, filePath)
  if (spec.startsWith('@/') && !Object.prototype.hasOwnProperty.call(STUBS, spec)) return resolveAliasDep(spec, filePath)
  return null
}

async function collectDepRewrites(code, filePath) {
  const depMatches = [...code.matchAll(/from \x27([\w@.][^\x27]*)\x27/g)]
  const rewrites = new Map()
  for (const match of depMatches) {
    const target = await rewriteTargetFor(match[1], filePath)
    if (target !== null) rewrites.set(match[1], target)
  }
  return rewrites
}

async function compileVue(filePath) {
  const cached = compiledVueUrls.get(filePath)
  if (cached) return cached
  const source = fs.readFileSync(filePath, 'utf8')
  const { descriptor, errors } = parse(source, { filename: filePath })
  if (errors.length > 0) throw new Error(`SFC parse failed: ${filePath}: ${errors.map((e) => e.message).join('; ')}`)
  const id = `probe${compiledSeq++}`
  const script = compileScript(descriptor, { id, inlineTemplate: true })
  let code = script.content
  const rewrites = await collectDepRewrites(code, filePath)
  code = code.replace(/from \x27([\w@.][^\x27]*)\x27/g, (full, spec) => (rewrites.has(spec) ? `from \x27${rewrites.get(spec)}'` : full))
  const out = await esbuildTransform(code, { loader: 'ts', format: 'esm', target: 'es2022' })
  const outPath = path.join(outDir, `${path.basename(filePath, '.vue')}-${compiledSeq++}.mjs`)
  fs.writeFileSync(outPath, out.code)
  compiledVueUrls.set(filePath, outPath)
  return outPath
}

const entryVue = path.resolve(repoRoot, 'packages/renderer/src/components/settings/update/UpdatePage.vue')
await compileVue(entryVue)

const hookSource = `
const STUBS = ${JSON.stringify(STUBS)}
const ENTRY = ${JSON.stringify({ [entryVue]: pathToFileURL(compiledVueUrls.get(entryVue)).href })}
export async function resolve(specifier, context, nextResolve) {
  if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
    return { url: STUBS[specifier], format: 'module', shortCircuit: true }
  }
  if (context.parentURL && context.parentURL.startsWith('data:') && !specifier.startsWith('.') && !specifier.startsWith('file:')) {
    return nextResolve(specifier, { ...context, parentURL: pathToFileURL(${JSON.stringify(repoRoot + path.sep)}).href })
  }
  if (specifier.endsWith('.vue')) {
    const parentPath = context.parentURL && !context.parentURL.startsWith('data:')
      ? fileURLToPath(context.parentURL)
      : ${JSON.stringify(repoRoot + path.sep)}
    const filePath = path.resolve(path.dirname(parentPath), specifier)
    const url = ENTRY[filePath]
    if (url) return { url, format: 'module', shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
`

registerHook(
  `data:text/javascript;base64,${Buffer.from('import { fileURLToPath, pathToFileURL } from "node:url"\nimport path from "node:path"\n' + hookSource).toString('base64')}`,
  import.meta.url,
)

const { Window } = await import('happy-dom')
const domWindow = new Window()
globalThis.window = domWindow
globalThis.document = domWindow.document
for (const key of ['Element', 'HTMLElement', 'SVGElement', 'Node', 'Text', 'Comment', 'DocumentFragment', 'ShadowRoot', 'DOMParser', 'customElements', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'navigator', 'CSS', 'location', 'history', 'localStorage']) {
  if (domWindow[key] !== undefined && globalThis[key] === undefined) globalThis[key] = domWindow[key]
}
globalThis.__APP_VERSION__ = '0.0.0-test'

const { mount, flushPromises } = await import('@vue/test-utils')
const { createAppUpdateController } = await import(
  '../../packages/renderer/src/composables/features/settings/useAppUpdate.ts'
)

function makeRelease(version) {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: `notes ${version}`,
    publishedAt: '2026-07-01T00:00:00Z',
    htmlUrl: 'https://example.com/release',
    assets: {},
    compat: {
      schemaVersion: 1,
      canonicalVersion: 1,
      generatedBy: 'test',
      fromRange: 1,
      entries: [{ fromVersion: '0.0.0-test', decision: 'compatible', reasons: [], fastPath: true, faces: [], chain: [] }],
    },
  }
}

function makeIpc() {
  const calls = { checkForUpdate: [], updateDownload: [], updateInstall: [] }
  const fns = {
    async checkForUpdate(opts) {
      calls.checkForUpdate.push(opts ?? null)
      return { info: null, rateLimited: false }
    },
    async updateDownload(version) {
      calls.updateDownload.push(version)
      return { downloaded: true }
    },
    async updateInstall() {
      calls.updateInstall.push(1)
      return { triggerRestart: true }
    },
    async getPreloaded() {
      return globalThis.__probePreloaded ? globalThis.__probePreloaded() : null
    },
    async getPendingUpdate() {
      return null
    },
    async getLaunchResult() {
      return null
    },
    async getUpdateSettings() {
      return { preDownload: false, autoUpdate: false }
    },
    async openExternal() {},
    onUpdateProgress() {
      return () => {}
    },
    onUpdateError() {
      return () => {}
    },
  }
  return { calls, fns }
}

function makeWs(snapshot) {
  const calls = { getStatus: 0, check: 0, download: 0, install: 0 }
  let next = snapshot
  let progressCb = null
  return {
    calls,
    setSnapshot(s) {
      next = s
    },
    async getStatus() {
      calls.getStatus++
      return next
    },
    async check() {
      calls.check++
      return next
    },
    async download() {
      calls.download++
      return { accepted: true, version: '0.9.0' }
    },
    async install() {
      calls.install++
      return { accepted: true, version: '0.9.0' }
    },
    onProgress(cb) {
      progressCb = cb
      return () => {
        progressCb = null
      }
    },
    onError() {
      return () => {}
    },
    onReceipt() {
      return () => {}
    },
    fireProgress(frame) {
      progressCb?.(frame)
    },
  }
}

function baseSnapshot(phase, extra) {
  return { phase, currentVersion: '2.3.4', latestRelease: null, preloadedVersion: null, rateLimited: false, error: null, ...extra }
}

function makeHarness(routeState, snapshot) {
  globalThis.__probeRouteState = () => ({ ...routeState })
  globalThis.__probePreloaded = null
  const ipc = makeIpc()
  const ws = makeWs(snapshot)
  const route = () => ({ ...routeState })
  const controller = createAppUpdateController({ ipc: ipc.fns, ws, route })
  globalThis.__probeUpdateController = () => ({
    state: controller.state,
    checkForUpdate: controller.checkForUpdate,
    performDownload: controller.performDownload,
    performInstall: controller.performInstall,
    openFallbackUrl: controller.openFallbackUrl,
    initAutoCheck: controller.initAutoCheck,
    checkClientForUpdate: controller.checkClientForUpdate,
    performClientDownload: controller.performClientDownload,
    performClientInstall: controller.performClientInstall,
    subscribeProgress: controller.subscribeProgress,
  })
  return { ipc, ws, controller }
}

async function mountPage() {
  const { default: UpdatePage } = await import(
    '../../packages/renderer/src/components/settings/update/UpdatePage.vue'
  )
  const wrapper = mount(UpdatePage)
  await flushPromises()
  return wrapper
}

{
  const routeState = { remoteActive: false, upstreamReady: true }
  makeHarness(routeState, baseSnapshot('idle'))
  const w = await mountPage()
  check('local 单入口：原版版本 pill 展示本机版本', w.find('[data-testid="current-version-pill"]').text() === 'v0.0.0-test')
  check('local 单入口：不渲染客户端检查按钮', !w.find('[data-testid="client-update-check"]').exists())
  check('local 单入口：不渲染服务端版本行', !w.find('[data-testid="server-version-pill"]').exists())
  check('local 单入口：不渲染服务端区与客户端区容器', !w.find('[data-testid="update-server-section"]').exists() && !w.find('[data-testid="update-client-section"]').exists())
  check('local 单入口：UpdateCheckCard 检查按钮在场且无服务端专属标识', w.find('[data-testid="settings-update-check"]').exists() && !w.find('[data-testid="server-update-label"]').exists())
  w.unmount()
}

{
  const routeState = { remoteActive: true, upstreamReady: true }
  const { ipc, ws } = makeHarness(routeState, baseSnapshot('idle'))
  const w = await mountPage()
  const serverSection = w.find('[data-testid="update-server-section"]')
  const clientSection = w.find('[data-testid="update-client-section"]')
  check('remote 双区：服务端区与客户端区均渲染', serverSection.exists() && clientSection.exists())
  check('remote 双区：服务端区标题含服务端标识', serverSection.text().includes('updatePage.serverSectionTitle'))
  check('remote 双区：客户端区标题为客户端（本机）', clientSection.text().includes('updatePage.clientSectionTitle'))
  check('remote 双区：服务端 pill 展示 WS currentVersion', serverSection.find('[data-testid="server-version-pill"]').text() === 'v2.3.4')
  check('remote 双区：客户端 pill 展示本机版本', clientSection.find('[data-testid="current-version-pill"]').text() === 'v0.0.0-test')
  check('remote 双区：服务端按钮显式服务端标识', serverSection.find('[data-testid="server-update-label"]').text().includes('updatePage.serverLabel') && serverSection.find('[data-testid="settings-update-check"]').text().includes('updatePage.serverCheckLabel'))
  check('remote 双区：客户端按钮在本机客户端区且客户端区无服务端按钮', clientSection.find('[data-testid="client-update-check"]').exists() && !clientSection.find('[data-testid="settings-update-check"]').exists() && !serverSection.find('[data-testid="client-update-check"]').exists())

  await serverSection.find('[data-testid="settings-update-check"]').trigger('click')
  await flushPromises()
  check('remote 服务端按钮走 WS 域且不打本机 IPC 面', ws.calls.check === 1 && ipc.calls.checkForUpdate.length === 0)

  ipc.fns.checkForUpdate = async (opts) => { ipc.calls.checkForUpdate.push(opts ?? null); return { info: makeRelease('1.2.3'), rateLimited: false } }
  await clientSection.find('[data-testid="client-update-check"]').trigger('click')
  await flushPromises()
  check('客户端检查走本机 IPC 面', ipc.calls.checkForUpdate.length === 1)
  checkEq('客户端检查 force 透传', JSON.stringify(ipc.calls.checkForUpdate[0]), '{"force":true}')
  check('客户端检查不打 WS 域', ws.calls.check === 1)
  check('客户端 available 渲染新版本号', clientSection.find('[data-testid="client-update-version"]').text().includes('"version":"1.2.3"'))
  await clientSection.find('[data-testid="client-update-download"]').trigger('click')
  await flushPromises()
  checkEq('客户端下载走本机 IPC 面（version 意图）', ipc.calls.updateDownload[0], '1.2.3')
  check('客户端下载不打 WS 域', ws.calls.download === 0)
  check('客户端下载完成呈现安装入口', clientSection.find('[data-testid="client-update-install"]').exists())
  await clientSection.find('[data-testid="client-update-install"]').trigger('click')
  await flushPromises()
  await w.find('[data-testid="client-update-confirm-install"]').trigger('click')
  await flushPromises()
  check('客户端安装走本机 IPC 面', ipc.calls.updateInstall.length === 1)
  check('客户端安装不打 WS 域', ws.calls.install === 0)
  check('客户端安装触发重启后呈现即将重启', clientSection.find('[data-testid="client-update-restarting"]').exists())
  w.unmount()
}

{
  const routeState = { remoteActive: true, upstreamReady: true }
  const { ipc, ws, controller } = makeHarness(routeState, baseSnapshot('available', { latestRelease: makeRelease('0.9.0') }))
  const w = await mountPage()
  check('服务端 9 态接 WS 快照（available）', controller.state.state === 'available')
  await w.find('[data-testid="settings-update-download"]').trigger('click')
  await flushPromises()
  check('服务端下载走 WS update 域', ws.calls.download === 1)
  check('服务端下载不打本机 IPC 面', ipc.calls.updateDownload.length === 0)
  ws.calls.download = 0
  controller.state.state = 'downloaded'
  await flushPromises()
  check('服务端 downloaded 相位呈现重启安装入口', w.find('[data-testid="settings-update-install"]').exists())
  await w.find('[data-testid="settings-update-install"]').trigger('click')
  await flushPromises()
  await w.find('[data-testid="settings-update-confirm-install"]').trigger('click')
  await flushPromises()
  check('服务端安装走 WS update 域', ws.calls.install === 1)
  check('服务端安装不打本机 IPC 面', ipc.calls.updateInstall.length === 0)
  w.unmount()
}

{
  const routeState = { remoteActive: true, upstreamReady: false }
  const { ipc, ws, controller } = makeHarness(routeState, baseSnapshot('idle'))
  const w = await mountPage()
  await w.find('[data-testid="settings-update-check"]').trigger('click')
  await flushPromises()
  check('态混淆拒绝：未就绪时服务端检查拒绝进 error', controller.state.state === 'error')
  check('态混淆拒绝：未就绪时服务端检查不打 WS 域', ws.calls.check === 0)
  check('态混淆拒绝：未就绪时服务端检查不回落本机 IPC 面', ipc.calls.checkForUpdate.length === 0)
  await w.find('[data-testid="client-update-check"]').trigger('click')
  await flushPromises()
  check('态混淆拒绝：未就绪时客户端检查显式本机意图照走 IPC 面', ipc.calls.checkForUpdate.length === 1)
  check('态混淆拒绝：客户端检查不打 WS 域', ws.calls.check === 0)
  w.unmount()
}

{
  const routeState = { remoteActive: false, upstreamReady: true }
  const { ipc, ws, controller } = makeHarness(routeState, baseSnapshot('idle'))
  const w = await mountPage()
  ws.fireProgress({ phase: 'downloading', progress: { percent: 100 } })
  await flushPromises()
  check('广播驱动：progress percent=100 → downloaded 重启入口自动在场（无手动刷新）', w.find('[data-testid="settings-update-install"]').exists())
  check('广播驱动：9 态切 downloaded', controller.state.state === 'downloaded')
  check('广播驱动：全程未打 IPC 面', ipc.calls.checkForUpdate.length === 0)
  w.unmount()
}

{
  const routeState = { remoteActive: false, upstreamReady: true }
  makeHarness(routeState, baseSnapshot('downloading', { latestRelease: makeRelease('0.9.0'), progress: { percent: 42, bytes: 1024 } }))
  const first = await mountPage()
  check('9 态适配：local 挂载即拉 status，downloading 进度渲染（42%）', first.text().includes('"percent":42'))
  first.unmount()
  const second = await mountPage()
  check('页面重载：local 重新挂载后 downloading 进度仍可见（42%）', second.text().includes('"percent":42'))
  second.unmount()
}

{
  const routeState = { remoteActive: true, upstreamReady: true }
  makeHarness(routeState, baseSnapshot('idle'))
  globalThis.__probePreloaded = () => ({ release: makeRelease('1.2.3'), filePath: '/tmp/pkg.zip' })
  const w = await mountPage()
  check('客户端恢复：挂载拉 getPreloaded 恢复已下载重启入口', w.find('[data-testid="client-update-install"]').exists())
  w.unmount()
}

{
  const zh = (await import('../../packages/renderer/src/i18n/locales/zh-CN/updatePage.ts')).default
  const en = (await import('../../packages/renderer/src/i18n/locales/en-US/updatePage.ts')).default
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  checkEq('i18n 双侧键集合一致', JSON.stringify(zhKeys), JSON.stringify(enKeys))
  check('i18n 键齐备：区标题与服务端按钮标识键齐备', zhKeys.join(',') === 'clientLabel,clientSectionTitle,serverCheckLabel,serverLabel,serverSectionTitle,serverVersionUnavailable')
  check('i18n 服务端标识文案含服务端、客户端标题含客户端（本机）', zh.serverSectionTitle.includes('服务端') && zh.clientSectionTitle.includes('客户端（本机）') && zh.serverCheckLabel.includes('服务端'))
  check('i18n 双侧语义对应：键值非空', zhKeys.every((k) => String(zh[k]).length > 0 && String(en[k]).length > 0))
}

finish()
process.exit(0)
