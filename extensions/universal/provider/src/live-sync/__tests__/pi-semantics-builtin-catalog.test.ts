/**
 * pi 语义 guard 探针 —— 登记表 docs/pi-semantics.json 的 PS-116。
 *
 * 为什么单列一个探针：PS-116 是「删除目录投喂（catalog overlay 注入）后，内置 provider 的
 * 可见模型集仍由 pi 自己保证」的唯一机器依据。它同时支撑两个方向的结论：
 * - 正向：执行侧无需 taiji 补投——内置快照 ⊕ pi.dev 目录（withRemoteCatalog）⊕ models.json
 *   （applyModelsJson）三层都在 pi 进程内组合，目录独有模型由 pi 自身刷新提供且可落盘；
 * - 反向：任何带 models 的 registerProvider 经 applyExtension 整体替换，会挤掉 models.json
 *   的同 provider 自定义模型——目录投喂正是以 models 注入模型集，因此它必然让自定义模型
 *   不可切换（本 PR 删除它的根因）。
 *
 * 这两条一旦被 pi 改掉（合并时机 / isNewer 的 lastModified 门 / applyModelsJson 叠加顺序），
 * 删除决定的前提就无声失效——所以关键结论（合并面 / 时刻门 / 落盘恢复 / 叠加顺序）都真跑
 * 组合链断言，源码层只用来钉住装配点（包装覆盖面、RPC 启动刷新调用点）。
 *
 * 隔离方式：modelsPath / modelsStorePath / authPath 全部指 tmp（不触真实 ~/.pi/agent）；目录请求
 * 全部被假 fetch 拦截（零真实网络）。pi 只在 provider 被认为「已配置」时才发起目录请求，故用例
 * 临时置 MINIMAX_CN_API_KEY（pi-ai minimax-cn 的 apiKey env 名），用完恢复。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { getBuiltinModelDataGeneratedAt, getBuiltinModels } from '@earendil-works/pi-ai/providers/all'

// ── pi 实装 dist 源码读取（源码层断言的输入；同 pi-semantics-registry 的解析方式）──
const PI_AGENT_DIST = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')))

function readDist(relPath: string): string {
  return readFileSync(join(PI_AGENT_DIST, relPath), 'utf-8')
}

/** 关键语句在源码中的行号（1-based）。找不到返回 -1，调用方据此断言存在性。 */
function lineOf(source: string, needle: string): number {
  const idx = source.indexOf(needle)
  if (idx === -1) return -1
  return source.slice(0, idx).split('\n').length
}

/** `needle` 在 `startNeedle` **之后**首次出现的行号（1-based；限定函数体后再判先后）。 */
function lineOfAfter(source: string, startNeedle: string, needle: string): number {
  const start = source.indexOf(startNeedle)
  if (start === -1) return -1
  const offset = source.slice(0, start).split('\n').length - 1
  const idx = source.slice(start).indexOf(needle)
  if (idx === -1) return -1
  return offset + source.slice(start, start + idx).split('\n').length
}

const MODEL_RUNTIME = () => readDist('core/model-runtime.js')
const REMOTE_CATALOG = () => readDist('core/remote-catalog-provider.js')
const MAIN = () => readDist('main.js')

// ── 被测 provider 与假目录条目 ─────────────────────────────────────────
/** 内置目录 provider（4 个 chat 模型；apiKey env 名 = MINIMAX_CN_API_KEY，见下）。 */
const PROVIDER = 'minimax-cn'
const API_KEY_ENV = 'MINIMAX_CN_API_KEY'
/** 目录来源地：假 fetch 之外的请求一律 404，任何真实域名都不会被访问。 */
const CATALOG_ORIGIN = 'https://catalog.probe.invalid'
const DAY_MS = 24 * 60 * 60 * 1000
const CATALOG_CHAT_ID = 'Catalog-Only-Chat'
const CATALOG_IMAGE_ID = 'Catalog-Only-Image'

let tmpDir: string
let savedApiKey: string | undefined
const builtinGeneratedAt = () => getBuiltinModelDataGeneratedAt()

/** 目录条目：chat 一条、image 一条（后者只应出现在 getAllModels，用于区分两种合并口）。 */
function catalogBody(): unknown[] {
  const endpoint = getBuiltinModels(PROVIDER)[0].baseUrl
  return [
    {
      id: CATALOG_CHAT_ID,
      name: 'Catalog Only Chat',
      type: 'chat',
      api: 'anthropic-messages',
      baseUrl: endpoint,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0 },
      contextWindow: 1000,
      maxTokens: 100,
    },
    {
      id: CATALOG_IMAGE_ID,
      name: 'Catalog Only Image',
      type: 'image',
      api: 'anthropic-messages',
      baseUrl: endpoint,
      input: ['text'],
      output: ['image'],
      cost: { input: 0, output: 0 },
      contextWindow: 1000,
    },
  ]
}

type CatalogGate = { requests: string[]; restore: () => void }

/**
 * 安装承接 pi.dev 目录请求的假 fetch（`last-modified` 由调用方指定 = 测 isNewer 门的唯一变量）。
 * 只替换网络边界：pi 的组合 / 发布 / 落盘逻辑全部是真实现。
 */
function installCatalogFetch(lastModified: number): CatalogGate {
  const originalFetch = globalThis.fetch
  const requests: string[] = []
  const stub: typeof fetch = async (input) => {
    const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    requests.push(url)
    const providerId = /\/api\/models\/providers\/([^?]+)/.exec(url)?.[1]
    if (providerId !== encodeURIComponent(PROVIDER)) {
      // 其他 provider 不是本探针的被测面：回 404 让 pi 走「无目录」分支（不发第二次请求）
      return new Response('not a probe catalog request', { status: 404 })
    }
    return new Response(JSON.stringify(catalogBody()), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'last-modified': new Date(lastModified).toUTCString(),
        etag: '"probe-catalog"',
      },
    })
  }
  globalThis.fetch = stub
  return { requests, restore: () => { globalThis.fetch = originalFetch } }
}

/** 可见 chat 模型 id（getModels 即最终可见集合）。 */
function visibleIds(rt: ModelRuntime): string[] {
  return rt.getModels(PROVIDER).map((model) => model.id)
}

/** 全部类型可见模型 id（getAllModels 的合并口）。 */
function allVisibleIds(rt: ModelRuntime): string[] {
  return rt.getAllModels(PROVIDER).map((model) => model.id)
}

async function newRuntime(options: { modelsPath?: string | null; modelsStorePath?: string; catalogBaseUrl?: string }) {
  return ModelRuntime.create({
    modelsPath: options.modelsPath ?? null,
    modelsStorePath: options.modelsStorePath,
    refreshOnCreate: false,
    authPath: join(tmpDir, 'auth.json'),
    catalogBaseUrl: options.catalogBaseUrl ?? CATALOG_ORIGIN,
  })
}

/** 一个 providers 为空的 models.json（隔离文件；不存在时 ModelConfig 也能读，但写出来更明确）。 */
function emptyModelsJson(name: string): string {
  const path = join(tmpDir, name)
  writeFileSync(path, JSON.stringify({ providers: {} }))
  return path
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'pi-semantics-builtin-catalog-'))
  savedApiKey = process.env[API_KEY_ENV]
  process.env[API_KEY_ENV] = 'probe-key'
})

afterAll(() => {
  if (savedApiKey === undefined) delete process.env[API_KEY_ENV]
  else process.env[API_KEY_ENV] = savedApiKey
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ─────────────────────────────────────────────────────────────────────
describe('PS-116 ① —— 内置 provider 逐个套 withRemoteCatalog（chat 段 / 全类型两个合并口）', () => {
  it('源码层：create 的 builtinProviders 逐个包装（非 special-case provider 套 withRemoteCatalog）', () => {
    const src = MODEL_RUNTIME()
    // 1.12.0：包装点从 `builtinProviders().map(...)` 链改为「数组展开 + 统一 .map」——数组
    // 额外并入了 app 自备 client 的 googleAiUltraProvider（上游 CLI app 自注册形态）。
    const listLine = lineOf(src, '...builtinProviderCatalog.builtinProviders(),')
    expect(listLine, '内置 provider 数组展开点缺失').toBeGreaterThan(0)
    // radius 直通例外 → openrouter 个性化目录例外 → 其余 withRemoteCatalog，三者按序
    const radiusLine = lineOfAfter(src, '...builtinProviderCatalog.builtinProviders(),', 'if (provider.id === "radius")')
    expect(radiusLine, 'radius 直通例外缺失').toBeGreaterThan(listLine)
    const personalizedLine = lineOfAfter(src, 'if (provider.id === "radius")', 'return withPersonalizedCatalog(provider, personalizeOpenRouterCatalog, options.catalogBaseUrl, builtinModelDataGeneratedAt);')
    expect(personalizedLine, 'openrouter 的 withPersonalizedCatalog 例外分支缺失').toBeGreaterThan(radiusLine)
    const remoteLine = lineOfAfter(src, 'withPersonalizedCatalog(provider, personalizeOpenRouterCatalog, options.catalogBaseUrl, builtinModelDataGeneratedAt);', 'return withRemoteCatalog(provider, options.catalogBaseUrl, builtinModelDataGeneratedAt);')
    expect(remoteLine, 'withRemoteCatalog 包装缺失——内置 provider 不再获得 pi.dev 目录').toBeGreaterThan(personalizedLine)
  })

  it('源码层：getModels 只合并 chat 段、getAllModels 合并全类型，且 refreshModelsAuth 恒 configured', () => {
    const src = REMOTE_CATALOG()
    const factoryLine = lineOf(src, 'export function withRemoteCatalog(provider, catalogBaseUrl = DEFAULT_CATALOG_BASE_URL, localGeneratedAt) {')
    expect(factoryLine).toBeGreaterThan(0)
    const getModelsLine = lineOfAfter(src, 'export function withRemoteCatalog(', 'getModels: () => mergeModels(provider.getModels(), dynamicModels.filter((model) => isModelType(model, "chat"))),')
    const getAllModelsLine = lineOfAfter(src, 'export function withRemoteCatalog(', 'getAllModels: () => mergeModels(provider.getAllModels?.() ?? provider.getModels(), dynamicModels),')
    const authLine = lineOfAfter(src, 'export function withRemoteCatalog(', 'refreshModelsAuth: "configured",')
    expect(getModelsLine, 'chat 段合并口缺失').toBeGreaterThan(factoryLine)
    expect(getAllModelsLine, '全类型合并口缺失').toBeGreaterThan(factoryLine)
    expect(authLine, 'refreshModelsAuth="configured" 缺失（stale 登录会挡住目录刷新）').toBeGreaterThan(factoryLine)
  })

  it('运行时层：目录独有 chat 模型进 getModels，image 模型只进 getAllModels', async () => {
    const modelsPath = emptyModelsJson('merge-models.json')
    const gate = installCatalogFetch(builtinGeneratedAt() + DAY_MS)
    try {
      const rt = await newRuntime({ modelsPath, modelsStorePath: join(tmpDir, 'merge-store.json') })
      expect(rt.getProvider(PROVIDER)?.refreshModelsAuth).toBe('configured')
      expect(typeof rt.getProvider(PROVIDER)?.refreshModels).toBe('function')

      const baselineIds = getBuiltinModels(PROVIDER).map((model) => model.id)
      expect(visibleIds(rt)).toEqual(baselineIds) // 前置：刷新前无目录条目（防后置断言恒真）

      const result = await rt.refresh({ allowNetwork: true, providers: [PROVIDER] })
      expect([...result.errors.keys()], '目录刷新报错——后续断言会因无目录而假红').toEqual([])
      expect(gate.requests).toHaveLength(1)
      expect(gate.requests[0]).toContain(`/api/models/providers/${PROVIDER}`)

      expect(visibleIds(rt)).toEqual([...baselineIds, CATALOG_CHAT_ID])
      expect(allVisibleIds(rt)).toEqual([...baselineIds, CATALOG_CHAT_ID, CATALOG_IMAGE_ID])
    } finally {
      gate.restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────
describe('PS-116 ② —— RPC 启动后台刷新一次并把目录落盘（离线启动仍可读）', () => {
  it('源码层：appMode==="rpc" 且非 offline 时 void modelRuntime.refresh({signal})', () => {
    const src = MAIN()
    const rpcLine = lineOf(src, 'if (!offlineMode && appMode === "rpc") {')
    expect(rpcLine, 'RPC 启动的后台刷新入口缺失').toBeGreaterThan(0)
    const refreshLine = lineOfAfter(src, 'if (!offlineMode && appMode === "rpc") {', '.refresh({ signal: controller.signal })')
    expect(refreshLine, '后台 refresh 调用缺失').toBeGreaterThan(rpcLine)
    // 不 await（后台）：调用点以 void 起头，会话立即可用
    const voidLine = lineOfAfter(src, 'if (!offlineMode && appMode === "rpc") {', 'void modelRuntime')
    expect(voidLine, '后台 refresh 应为 void（不 await）').toBeGreaterThan(rpcLine)
    expect(voidLine).toBeLessThan(refreshLine)
  })

  it('运行时层：网络刷新的目录写进 models-store.json，新 runtime 零网络相位从它恢复', async () => {
    const modelsPath = emptyModelsJson('persist-models.json')
    const storePath = join(tmpDir, 'persist-models-store.json')
    const gate = installCatalogFetch(builtinGeneratedAt() + DAY_MS)
    try {
      const online = await newRuntime({ modelsPath, modelsStorePath: storePath })
      const result = await online.refresh({ allowNetwork: true, providers: [PROVIDER] })
      expect([...result.errors.keys()]).toEqual([])
      expect(visibleIds(online)).toContain(CATALOG_CHAT_ID)

      // 落盘形态 = { [providerId]: { models, lastModified, checkedAt, etag } }
      const stored = JSON.parse(readFileSync(storePath, 'utf-8')) as Record<string, { models: { id: string }[]; lastModified: number; checkedAt: number }>
      expect(stored[PROVIDER].models.map((model) => model.id)).toContain(CATALOG_CHAT_ID)
      expect(stored[PROVIDER].lastModified, '目录时刻未落盘——isNewer 门下次会失去基准').toBeGreaterThan(builtinGeneratedAt())

      // 新 runtime：只跑零网络本地恢复相位（allowNetwork:false），目录仍可见 = 离线可用
      const offline = await newRuntime({ modelsPath, modelsStorePath: storePath })
      expect(visibleIds(offline), '前置：本地恢复相位未跑前闭包应为空').not.toContain(CATALOG_CHAT_ID)
      const restored = await offline.refresh({ allowNetwork: false, providers: [PROVIDER] })
      expect([...restored.errors.keys()]).toEqual([])
      expect(visibleIds(offline)).toContain(CATALOG_CHAT_ID)
      expect(gate.requests, '本地恢复相位不得发起网络请求').toHaveLength(1)
    } finally {
      gate.restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────
describe('PS-116 ③ —— 目录条目仅当 lastModified 晚于内置快照时刻才生效（isNewer）', () => {
  it('源码层：isNewer 是严格大于比较，remoteModels 用它过滤', () => {
    const src = REMOTE_CATALOG()
    const isNewerLine = lineOf(src, 'function isNewer(lastModified, localGeneratedAt) {')
    expect(isNewerLine).toBeGreaterThan(0)
    expect(
      lineOfAfter(src, 'function isNewer(lastModified, localGeneratedAt) {', 'return localGeneratedAt === undefined || (lastModified !== undefined && lastModified > localGeneratedAt);'),
    ).toBeGreaterThan(isNewerLine)
    const remoteModelsLine = lineOf(src, 'function remoteModels(entry, localGeneratedAt) {')
    expect(remoteModelsLine).toBeGreaterThan(isNewerLine)
    expect(
      lineOfAfter(src, 'function remoteModels(entry, localGeneratedAt) {', 'return entry && isNewer(entry.lastModified, localGeneratedAt) ? entry.models : [];'),
    ).toBeGreaterThan(remoteModelsLine)
  })

  it('运行时层：目录的 last-modified 早于内置快照 → 条目不进可见集（网络与离线恢复都过滤）', async () => {
    const modelsPath = emptyModelsJson('stale-models.json')
    const storePath = join(tmpDir, 'stale-models-store.json')
    const gate = installCatalogFetch(builtinGeneratedAt() - DAY_MS)
    try {
      const rt = await newRuntime({ modelsPath, modelsStorePath: storePath })
      const result = await rt.refresh({ allowNetwork: true, providers: [PROVIDER] })
      expect([...result.errors.keys()]).toEqual([])
      expect(gate.requests).toHaveLength(1) // 请求确实发出（不是「没请求所以没生效」的假绿）
      expect(visibleIds(rt)).toEqual(getBuiltinModels(PROVIDER).map((model) => model.id))
      expect(allVisibleIds(rt)).not.toContain(CATALOG_IMAGE_ID)

      const offline = await newRuntime({ modelsPath, modelsStorePath: storePath })
      const restored = await offline.refresh({ allowNetwork: false, providers: [PROVIDER] })
      expect([...restored.errors.keys()]).toEqual([])
      expect(visibleIds(offline), '过期目录在离线恢复相位也不得生效').toEqual(getBuiltinModels(PROVIDER).map((model) => model.id))
    } finally {
      gate.restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────
describe('PS-116 ④ —— models.json 追加叠加；带 models 的 registerProvider 整体替换并挤掉自定义模型', () => {
  it('运行时层：extension 无 models 时 models.json 自定义模型保留，带 models 时被替换掉', async () => {
    const modelsPath = join(tmpDir, 'overlay-models.json')
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          [PROVIDER]: {
            baseUrl: 'https://models-json.example.test',
            models: [
              {
                id: 'Json-Custom-Model',
                name: 'Json Custom Model',
                api: 'anthropic-messages',
                baseUrl: 'https://models-json.example.test',
                input: ['text'],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                reasoning: false,
                contextWindow: 1000,
                maxTokens: 100,
              },
            ],
          },
        },
      }),
    )
    const rt = await newRuntime({ modelsPath, modelsStorePath: join(tmpDir, 'overlay-store.json') })
    expect(rt.getError(), 'models.json 未被 pi 接受——后续断言会测错层').toBeUndefined()

    const baselineIds = getBuiltinModels(PROVIDER).map((model) => model.id)
    // applyModelsJson：追加（顺序 = 内置快照在前、自定义在后）
    expect(visibleIds(rt)).toEqual([...baselineIds, 'Json-Custom-Model'])

    // extension 无 models（只覆写 baseUrl）→ applyExtension 走 baseUrl 分支，models.json 条目保留
    rt.registerProvider(PROVIDER, { baseUrl: 'https://extension.example.test' })
    expect(visibleIds(rt)).toEqual([...baselineIds, 'Json-Custom-Model'])

    // extension 带 models → applyExtension 只取注入集（映射替换），models.json 自定义模型被挤掉
    rt.registerProvider(PROVIDER, { models: getBuiltinModels(PROVIDER).map((model) => ({ ...model })) })
    expect(visibleIds(rt)).toEqual(baselineIds)
    expect(visibleIds(rt), '带 models 的注册未替换 models.json 叠加层——PS-116 反向结论失效').not.toContain('Json-Custom-Model')
  })
})
