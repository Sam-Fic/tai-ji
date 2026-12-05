/**
 * pinst 探针共享库（provider-instances 真机验收 T1-T7 + B1，scripts/provider-instances/scenarios/*）。
 *
 * 只做装配与断言辅助：数据目录文件预置/读取（隔离实例目录内，非 mock）+ RPC reply 的
 * 语义投影 + 条件轮询。断言本体（ev.assert 调用）留在各 scenario——这里不持有判定权。
 *
 * 全部路径公式与产品侧同源（运行时从 dataDir 推导，无硬编码机器路径）：
 *   provider-instances.json = <dataDir>/provider-instances.json
 *   models.json / auth.json / settings.json = <dataDir>/agent/…
 *   extras providers.json = <dataDir>/agent/config/providers.json
 *   remote-config provider-model-metadata.json = <dataDir>/remote-config/provider-model-metadata.json
 *   runtime 日志 = <dataDir>/logs/runtime-*.log
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))

/** verify-taiji lib（runner 同款 instance 生命周期原语，重启类场景复用）。 */
export const INSTANCE_LIB_URL = path.join(LIB_DIR, '..', '..', '..', '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'instance.mjs')

// ── 路径 ─────────────────────────────────────────────────────────

export const instancesFilePath = (dataDir) => path.join(dataDir, 'provider-instances.json')
export const modelsFilePath = (dataDir) => path.join(dataDir, 'agent', 'models.json')
export const authFilePath = (dataDir) => path.join(dataDir, 'agent', 'auth.json')
export const settingsFilePath = (dataDir) => path.join(dataDir, 'agent', 'settings.json')
export const extrasFilePath = (dataDir) => path.join(dataDir, 'agent', 'config', 'providers.json')
/** 远程配置域 5 缓存（runtime remote-config-fetch 唯一写方；附加段实例模型源 = 模板快照 ⊕ 本文件补丁）。 */
export const remoteMetadataFilePath = (dataDir) => path.join(dataDir, 'remote-config', 'provider-model-metadata.json')

export function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

export function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** 原始字节读取（损坏态字节保留断言用——不走 JSON 解析）。 */
export const readRaw = (filePath) => (fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null)

// ── 装配预置（全部写进隔离实例目录；运行中写入即时生效——runtime 侧读路径每次读盘） ──

/** 预置 provider-instances.json（实例定义 + 明文哨兵 key——探测零真实请求）。 */
export function seedInstancesFile(dataDir, instances) {
  writeJson(instancesFilePath(dataDir), { version: 1, instances })
}

/** auth.json 追加 api_key 条目（保留既有键；base provider 入 catalog 候选集 / 残留哨兵）。 */
export function addAuthEntry(dataDir, providerId, key) {
  const filePath = authFilePath(dataDir)
  const auth = readJsonIfExists(filePath) ?? {}
  auth[providerId] = { type: 'api_key', key }
  writeJson(filePath, auth)
}

/** settings.json enabledModels 白名单追加 pattern（`<id>/*` 形态；保留既有条目）。 */
export function addEnabledPatterns(dataDir, patterns) {
  const filePath = settingsFilePath(dataDir)
  const settings = readJsonIfExists(filePath) ?? {}
  const enabled = new Set(Array.isArray(settings.enabledModels) ? settings.enabledModels : [])
  for (const p of patterns) enabled.add(p)
  settings.enabledModels = [...enabled]
  writeJson(filePath, settings)
}

/** extras providers.json 追加条目（T4 删除链 extras 清理断言的预置面）。 */
export function addExtrasEntry(dataDir, providerId, extras) {
  const filePath = extrasFilePath(dataDir)
  const file = readJsonIfExists(filePath) ?? { version: 1, providers: {} }
  if (!file.providers || typeof file.providers !== 'object') file.providers = {}
  file.providers[providerId] = extras
  writeJson(filePath, file)
}

// ── RPC reply 语义投影 ───────────────────────────────────────────

/** config.getProviders（reply 帧 = config.providers）。 */
export async function getProviders(protocol) {
  return protocol.call('config.getProviders', {}, { timeoutMs: 60_000 })
}

/** provider 行查找（id 精确匹配）。 */
export function providerRow(reply, id) {
  return (reply.providers ?? []).find((p) => p.id === id)
}

/** model.list 的 providerId 分组投影：providerId → 有序 model id 数组。 */
export function modelIdsByProvider(ml) {
  const out = new Map()
  for (const m of ml.models ?? []) {
    const list = out.get(m.providerId) ?? []
    list.push(m.id)
    out.set(m.providerId, list)
  }
  return out
}

/** 集合相等（无序）。 */
export const sameSet = (a, b) => a.length === b.length && new Set(a).size === new Set(b).size && [...new Set(a)].every((x) => new Set(b).has(x))

/**
 * 条件轮询 model.list 直到 predicate 命中（禁固定 sleep——判定每轮重算）。
 * 返回最后一个 reply；predicate 永不命中返回 null（断言由调用方写）。
 */
export async function pollModelList(protocol, predicate, { timeoutMs = 20_000, intervalMs = 1_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  for (;;) {
    last = await protocol.call('model.list', {}, { timeoutMs: 60_000 })
    if (predicate(last)) return last
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/**
 * 重启类场景的第二段实例生命周期：停掉 runner 的实例（SIGTERM + 端口释放 + 客户端释放），
 * 用同一数据目录裸起一段新实例（不带 faux/llm 预置——seed-faux 遇已存在 settings.json
 * 会拒绝，重启段只验证持久化状态）。返回 { instance, protocol, doctor }；调用方收尾
 * 必须 `await handle.instance.dispose()`（只停进程不删目录——目录由 runner 收尾删）。
 */
export async function restartInstance(ctx, { nameSuffix = '-r2', waitReadyTimeoutMs = 120_000 } = {}) {
  const { createInstance } = await import(INSTANCE_LIB_URL)
  await ctx.instance.stop()
  // Electron 单实例锁（requestSingleInstanceLock 按 userData=<dataDir>/electron 锁）释放
  // 晚于端口释放：launcher 退出 ≠ Electron 主进程退出——锁未释放时第二段 Electron 拿不到锁
  // 即 app.quit()（runtime 无锁照常起，表现为「RPC 全通但 CDP 连不上」）。等锁文件消失再起。
  const singletonLock = path.join(ctx.dataDir, 'electron', 'SingletonLock')
  const lockGone = await pollFileAbsent(singletonLock, { timeoutMs: 20_000 })
  if (!lockGone) console.warn(`[pinst] SingletonLock 20s 未消失（${singletonLock}）——继续重启，第二段可能因单实例锁退出`)
  const inst2 = createInstance({
    repo: ctx.repo,
    dataDir: ctx.dataDir,
    name: `${ctx.instance.name}${nameSuffix}`,
    background: true,
  })
  await inst2.launch()
  await inst2.waitReady({ timeoutMs: waitReadyTimeoutMs })
  const doctor = await inst2.doctor()
  const protocol = await inst2.protocol()
  return { instance: inst2, protocol, doctor }
}

/** runtime 日志全文（损坏 warn / auto-fixed 判定的证据面）。 */
export const runtimeLogs = (dataDir) => {
  const dir = path.join(dataDir, 'logs')
  if (!fs.existsSync(dir)) return ''
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('runtime-'))
    .map((f) => {
      try {
        return fs.readFileSync(path.join(dir, f), 'utf8')
      } catch {
        return ''
      }
    })
    .join('\n')
}

/**
 * 设置页导航（provider 页）——后台窗口 click 分发偶发丢失（Modal 未挂载），条件重试：
 * 点 sidebar-settings → 等 settings-nav-provider 出现（未出则重点，≤tries 次）→
 * 点 settings-nav-provider → 等 waitSel（provider 页语义锚）出现。
 * 每轮判定重算（条件轮询形态），非固定 sleep。返回是否成功（断言由调用方写）。
 */
export async function openSettingsProviderPage(ui, waitSel, { tries = 3, stepMs = 10_000 } = {}) {
  for (let i = 0; i < tries; i++) {
    await ui.click('testid=sidebar-settings').catch(() => {})
    const opened = await waitForVisible(ui, 'testid=settings-nav-provider', { timeoutMs: stepMs })
    if (!opened) continue
    await ui.click('testid=settings-nav-provider').catch(() => {})
    if (await waitForVisible(ui, waitSel, { timeoutMs: stepMs })) return true
    // 弹层开着但 provider 页没切过去：重走整个链路（先关）
    await ui.click('testid=settings-close-btn').catch(() => {})
  }
  return false
}

/** 单选择器条件等待（ui.expectVisible 的不抛版）。 */
export async function waitForVisible(ui, sel, { timeoutMs = 10_000 } = {}) {
  try {
    await ui.expectVisible(sel, { timeoutMs })
    return true
  } catch {
    return false
  }
}

/** 条件轮询等文件消失（restartInstance 的单实例锁等待；判定每轮重算）。 */
async function pollFileAbsent(filePath, { timeoutMs, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!fs.existsSync(filePath)) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/**
 * 为重启后的实例构造独立 UI 封装（ctx.ui 绑定 runner 第一段实例的 page()——stop 后
 * 其 CDP 已死；重启段必须用新实例自己的 page + createUI）。screenshot 经传入的 ev 落 runDir。
 */
export async function makeUIFor(instance, ev, repo) {
  const page = await instance.page()
  const uiModule = await import(path.join(path.dirname(INSTANCE_LIB_URL), 'ui.mjs').replace(/\\/g, '/'))
  return { page, ui: uiModule.createUI({ page, evidence: ev, repo }) }
}
