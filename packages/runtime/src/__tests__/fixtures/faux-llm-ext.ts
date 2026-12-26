/**
 * faux LLM 层的测试专用 pi extension（pi 子进程内经 jiti 加载，勿 import 本文件——
 * 它只作为 `--extension` 参数被 spawnPiFixture 注入）。
 *
 * 职责：把 pi-ai 的 fauxProvider 注册为 pi 的 native provider（pi.registerProvider 的
 * native Provider 重载，0.84.4 实装），响应脚本从 env TAIJI_FAUX_SCRIPT 指定的 JSON
 * 文件读取（声明式、可序列化）。这是「真 pi 进程 + 真 extension 加载 + 假 LLM」注入
 * 路径的唯一 provider 挂载点——pi CLI bundle 无 faux，extension 注册是唯一通道。
 *
 * 跨进程契约：ScriptedStep 的 SSOT 是 ../equivalence/pi-fixture.ts（fixture 写 JSON，
 * 本文件读同构形态翻译）；两边类型靠序列化边界耦合，改动须两侧同步。
 *
 * 模型清单（四演员，语义由 pi-ai dist/models.js getSupportedThinkingLevels 锁定）：
 * - faux-1（reasoning:false）：spawnPiFixture faux 通道的默认 --model；档位恒 ['off']，
 *   是 thinking-level 钳制用例的确定性演员。
 * - faux-1-reasoning（reasoning:true，无 thinkingLevelMap）：档位
 *   ['off','minimal','low','medium','high']，是 thinking-level 正常档位用例的确定性
 *   演员——两演员让 thinking-level-effective-e2e 摆脱宿主 models.json 内容依赖。
 * - faux-1-b / faux-1-c（reasoning:false）：纯槽位演员，供「同一次装配内多个子进程需
 *   各自独立响应队列」的场景区分个体——subagent 探针（已随 collect 退役删除，git 可追溯；
 *   L2.5 faux 通道）的主 pi 与 N 个 subagent 子进程共享同一 TAIJI_FAUX_SCRIPT，靠
 *   model-keyed 脚本（见 loadScript）+ 各自 --model 选队：主 = faux-1-reasoning，
 *   子按派发时的 model 覆盖落到 b/c 槽位。行为差异全部由脚本步骤定义，模型本身无语义。
 * auth 恒 `{auth:{}}` 无需凭据（faux 实装），cost 恒 0，零网络——凭证无关/CI 可跑的机制基础。
 *
 * 双注册（e2e 真实进程层需求，2026-09-15）：同一 createFauxCore 实例同时挂两处——
 * ① pi.registerProvider（pi 主 loop 的 provider registry）；② pi-ai compat 的
 * apiProviderRegistry（registerApiProvider）。② 是给 extension 内经 llm-shared
 * callLLM → completeSimple 的调用方（rename-session 标题生成等）——compat 按
 * model.api 查 registry，不注册则抛 "No API provider registered for api: faux"。
 * 双注册共享同一响应队列：主 loop turn 与 extension 内 LLM 调用按全局到达序 shift
 * 消费同一脚本（探针实证 completeSimple 与 streamSimple 均吃到 setResponses 的步骤）。
 * vitest 侧既有消费者（pi-fixture / equivalence / idle-pi-reclaim）不走 compat 通道，
 * 行为不变；fauxProvider() 换 createFauxCore + createProvider 等价组合（fauxProvider
 * 内部即此组合，见 pi-ai dist/providers/faux.js）。
 *
 * reload 防重播种（进程级 once，见 factory 内 setResponses 检查）：pi reload 重跑 factory 时
 * 跳过播种——响应队列跨 reload 不回卷，reload 后的后续 turn 命中 faux 耗尽 error 是预期形态。
 * 依赖「reload 后队列重置」的消费者不存在（2026-09-19 排查：全部消费者中仅 skill-reload 三
 * spec 触发 reload，其余 e2e/runtime 单测均为单次加载，once 检查对其零行为差异）。
 */
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import {
  createFauxCore,
  createProvider,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  fauxThinking,
  type Provider,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type ToolCall,
} from '@earendil-works/pi-ai'
import { registerApiProvider } from '@earendil-works/pi-ai/compat'

/**
 * pi ExtensionAPI 的最小消费子集。本文件被 pi 子进程 jiti 加载，且 runtime 不依赖
 * pi-coding-agent 包（无法 import 完整 ExtensionAPI 类型）——结构化最小类型 +
 * 运行时收窄（asPiApi），不使用 any。
 */
interface MinimalPiExtensionApi {
  registerProvider(provider: Provider): unknown
}

/** 声明式响应步骤（同构副本，SSOT 见文件头；字段语义见 pi-fixture.ts ScriptedStep 注释） */
interface ScriptedStep {
  /** 确定性门闩名（[A-Za-z0-9_-]+）：本步流在 done 之前停住，直到测试侧落 latch-<name> 文件 */
  latch?: string
  thinking?: string
  text?: string
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>
  /** 缺省推导：error → 'error'；toolCalls 非空 → 'toolUse'；否则 'stop' */
  stopReason?: 'stop' | 'toolUse' | 'error' | 'aborted'
  error?: string
}

/** 运行时收窄 pi extension 入参（jiti 加载下无类型保障，缺 registerProvider 即 fail-fast）。 */
function asPiApi(pi: unknown): MinimalPiExtensionApi {
  if (typeof pi !== 'object' || pi === null) {
    throw new Error(`faux-ext: pi extension api 非对象（${typeof pi}）`)
  }
  if (typeof (pi as Record<string, unknown>)['registerProvider'] !== 'function') {
    throw new Error('faux-ext: pi extension api 缺 registerProvider 方法（pi 版本漂移？核对 0.84.x ExtensionAPI）')
  }
  return pi as MinimalPiExtensionApi
}

/** 读取并校验响应脚本 JSON。两种形态：
 *  - 数组：统一队列（spawnPiFixture faux 通道唯一形态——所有 turn 按序消费同一队列）；
 *  - 对象（model-keyed，subagent 探针通道）：{ "provider/id" | "id": ScriptedStep[] }，
 *    按本进程 argv 的 --model 值选队（subagent 树内主/子进程共享同一脚本文件与 env，
 *    以模型身份区分队列；key 匹配先全形后裸 id，:level 后缀剥除后比对）。 */
function loadScript(scriptPath: string): ScriptedStep[] {
  const parsed: unknown = JSON.parse(readFileSync(scriptPath, 'utf-8'))
  if (Array.isArray(parsed)) return parsed as ScriptedStep[]
  if (typeof parsed === 'object' && parsed !== null) {
    const map = parsed as Record<string, unknown>
    const ref = selfModelRef()
    if (ref === undefined) {
      // 无 --model argv（restore spawn 路径：模型终态由 pi 从 model_change entry 恢复，
      // --model 恒不拼进 restore args——P1 gate）→ 回退 default 键：settings default
      // provider/model（'provider/id' 全形）或唯一键（单队列脚本）。都不命中才抛
      const defaultFull = 'faux/faux-1' in map ? 'faux/faux-1' : undefined
      const defaultBare = 'faux-1' in map ? 'faux-1' : undefined
      const fallback = defaultFull ?? defaultBare
      if (fallback !== undefined && Object.keys(map).length > 1 && defaultFull === undefined) {
        throw new Error(`faux-ext: 脚本为 model-keyed 对象但本进程 argv 无 --model 且无默认键（${scriptPath}）`)
      }
      if (fallback === undefined) {
        throw new Error(`faux-ext: 脚本为 model-keyed 对象但本进程 argv 无 --model（${scriptPath}）——统一队列请用数组形态`)
      }
      return map[fallback] as ScriptedStep[]
    }
    const bareId = ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref
    const chosen = map[ref] ?? map[bareId]
    if (!Array.isArray(chosen)) {
      throw new Error(`faux-ext: model-keyed 脚本缺本进程模型 "${ref}" 的步骤数组（keys: ${Object.keys(map).join(', ')}；${scriptPath}）`)
    }
    return chosen as ScriptedStep[]
  }
  throw new Error(`faux-ext: TAIJI_FAUX_SCRIPT 内容必须是步骤数组或 model-keyed 对象，实际 ${typeof parsed}（${scriptPath}）`)
}

/** 本进程的 --model 词形（剥 :level 后缀）。无 --model 返回 undefined。 */
function selfModelRef(): string | undefined {
  const argv = process.argv
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === '--model') {
      const raw = argv[i + 1] ?? ''
      return raw.split(':')[0] ?? raw
    }
  }
  return undefined
}

const LATCH_NAME_RE = /^[A-Za-z0-9_-]+$/

/** 事件驱动等门闩释放（fs.watch 监听 gate 目录，无轮询）；abort 信号到达即提前返回。 */
function waitForLatchFile(latchDir: string, latchName: string, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  const gateFileName = `latch-${latchName}`
  const gatePath = join(latchDir, gateFileName)
  if (existsSync(gatePath)) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let watcher: FSWatcher
    function finish(fn: () => void): void {
      if (settled) return
      settled = true
      watcher.close()
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => finish(resolve)
    watcher = watch(latchDir, (_event, filename) => {
      if (filename !== null && filename.toString() !== gateFileName) return
      if (existsSync(gatePath)) finish(resolve)
    })
    watcher.on('error', (err) => finish(() => reject(err)))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

/**
 * 确定性门闩流包装：内容事件原样转发，仅在 done 之前停住等门闩释放（替代 TPS 固定速率窗）。
 * 等待期间若 pi abort（signal.aborted，或流已结束后才 abort），合成与 pi-ai 原生 abort
 * 同形的 error(aborted) 事件并收尾——abort 语义不因门闩而丢失。
 */
function latchStream(
  real: AssistantMessageEventStream,
  signal: AbortSignal | undefined,
  latchName: string,
  latchDir: string,
): AssistantMessageEventStream {
  const wrapped = createAssistantMessageEventStream()
  void (async () => {
    let partial: AssistantMessage | undefined
    try {
      for await (const event of real) {
        if (event.type === 'done') {
          await waitForLatchFile(latchDir, latchName, signal)
          if (signal?.aborted) {
            const base = partial ?? event.message
            const aborted: AssistantMessage = {
              ...base,
              stopReason: 'aborted',
              errorMessage: 'Request was aborted',
            }
            wrapped.push({ type: 'error', reason: 'aborted', error: aborted })
            wrapped.end(aborted)
            return
          }
        }
        if ('partial' in event) partial = event.partial
        wrapped.push(event)
      }
      wrapped.end(await real.result())
    } catch (error) {
      const resolved = partial ?? (await real.result().catch(() => undefined))
      const failed: AssistantMessage = {
        ...(resolved ?? {
          role: 'assistant',
          content: [],
          api: 'faux',
          provider: 'faux',
          model: 'faux-1',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'error',
          timestamp: Date.now(),
        }),
        stopReason: 'error',
        errorMessage: error instanceof Error ? error.message : String(error),
      }
      wrapped.push({ type: 'error', reason: 'error', error: failed })
      wrapped.end(failed)
    }
  })()
  return wrapped
}

/** 声明式步骤 → faux AssistantMessage（队列元素形态，逐轮 shift 消费）。 */
function toAssistantMessage(step: ScriptedStep): AssistantMessage {
  const blocks: Array<ReturnType<typeof fauxThinking> | { type: 'text'; text: string } | ReturnType<typeof fauxToolCall>> = []
  if (step.thinking !== undefined) blocks.push(fauxThinking(step.thinking))
  if (step.text !== undefined) blocks.push({ type: 'text', text: step.text })
  for (const tc of step.toolCalls ?? []) {
    blocks.push(fauxToolCall(tc.name, tc.args as ToolCall['arguments']))
  }
  const stopReason =
    step.stopReason ?? (step.error !== undefined ? 'error' : step.toolCalls !== undefined && step.toolCalls.length > 0 ? 'toolUse' : 'stop')
  return fauxAssistantMessage(blocks, {
    stopReason: stopReason as AssistantMessage['stopReason'],
    errorMessage: step.error,
  })
}

/** 防重播种的进程级单例槽（Symbol.for 同 key 即同一 symbol，跨 jiti 模块实例共享——理由见 factory 内检查注释） */
const SEEDED_KEY = Symbol.for('@taiji/faux-llm-ext.seeded')

export default function fauxLlmExtension(pi: unknown, _context: unknown): void {
  const scriptPath = process.env['TAIJI_FAUX_SCRIPT']
  if (scriptPath === undefined || scriptPath === '') {
    throw new Error('faux-ext: TAIJI_FAUX_SCRIPT env 未设置（响应脚本 JSON 路径）')
  }
  // 可选流控：tokensPerSecond > 0 才生效（token 级流式切块节奏），否则不限速
  const tpsRaw = Number(process.env['TAIJI_FAUX_TPS'] ?? '0')
  const tokensPerSecond = Number.isFinite(tpsRaw) && tpsRaw > 0 ? tpsRaw : undefined

  const steps = loadScript(scriptPath)
  const latchDir = process.env['TAIJI_FAUX_LATCH_DIR'] ?? ''
  const hasLatch = steps.some((step) => step.latch !== undefined)
  if (hasLatch) {
    for (const step of steps) {
      if (step.latch === undefined) continue
      if (!LATCH_NAME_RE.test(step.latch)) {
        throw new Error(`faux-ext: ScriptedStep.latch 名称非法：${JSON.stringify(step.latch)}`)
      }
      if (latchDir === '') {
        throw new Error('faux-ext: 脚本步骤声明了 latch 但 TAIJI_FAUX_LATCH_DIR 未设置')
      }
    }
  }
  const core = createFauxCore({
    provider: 'faux',
    api: 'faux',
    tokensPerSecond,
    models: [
      {
        id: 'faux-1',
        name: 'Faux 1 (reasoning off)',
        reasoning: false,
        input: ['text', 'image'],
        contextWindow: 128_000,
        maxTokens: 16_384,
      },
      {
        id: 'faux-1-reasoning',
        name: 'Faux 1 Reasoning (reasoning on)',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: 128_000,
        maxTokens: 16_384,
      },
      {
        id: 'faux-1-b',
        name: 'Faux 1 B (slot actor for per-child scripts)',
        reasoning: false,
        input: ['text', 'image'],
        contextWindow: 128_000,
        maxTokens: 16_384,
      },
      {
        id: 'faux-1-c',
        name: 'Faux 1 C (slot actor for per-child scripts)',
        reasoning: false,
        input: ['text', 'image'],
        contextWindow: 128_000,
        maxTokens: 16_384,
      },
    ],
  })

  // 防重播种（进程级 once）：pi reload 会重跑本 factory——resource-loader reload() 先
  // clearExtensionCache（缓存清空 + generation++），loadExtensionsCached 未命中后经 jiti
  // （moduleCache:false）重新求值本模块文件，模块级 flag 随新模块实例重置而无效，必须用
  // Symbol.for 进程级单例槽跨 jiti 实例存活（pi-subagents workflow-domain-state 同族防线）。
  // 无检查时 reload 把响应队列重置回队首 → 完成通知 triggerTurn 后主 agent 重放 toolCall 步 →
  // 幽灵 round-2 run（skill-reload e2e 托盘收尾断言假红的根因）。跳过播种后新 core 队列为空，
  // reload 后的后续 turn 命中 faux 耗尽语义（pi-ai "No more faux responses queued" error），
  // 与真实 LLM「回文本、不重跑工具」在「不再派发工具」上等价。
  // 退出通道（TAIJI_FAUX_RESEED_ON_RELOAD=1）：恢复「每次 factory 都播种」的旧语义。
  // 消费者 = restore/回收后继续对话的场景（idle-pi-reclaim）：pi 进程内 factory 会跑
  // 第二次（session_start 侧既有重载行为，探针实证 main/HEAD 一致），once 跳过播种会让
  // 新 core 空队列、后续 turn 命中 faux 耗尽 error。skill-reload 防重放语义与此相反
  // （reload 后队列必须空），两类消费者按 env 各选语义，fixture 不猜。
  if (process.env['TAIJI_FAUX_RESEED_ON_RELOAD'] === '1') {
    core.setResponses(steps.map(toAssistantMessage))
  } else if (Reflect.get(globalThis, SEEDED_KEY) !== true) {
    core.setResponses(steps.map(toAssistantMessage))
    Reflect.set(globalThis, SEEDED_KEY, true)
  }
  // 与 fauxProvider() 等价的 provider 组装（auth 形态照抄 pi-ai dist/providers/faux.js）
  // 可选首包延迟（TAIJI_FAUX_TTFT_MS）：模拟真实 LLM 的 time-to-first-token。faux 的流
  // 'start' 事件即时推送，message_start{assistant} 在投递后 ~16ms 即达，而 renderer 的停止
  // 位要等 submit reply（穿 BeforeSend hook 管线）+ Vue flush（实测 ~27ms）才上场——
  // 「dispatching 窗口点停止」面（R3：notice{kind:'turn-stopped'} 的「已停止：回复尚未开始」
  // 行）要求 abort 早于首个 assistant 实体，即时响应下该窗口结构性为负。env 门控（缺省 0 =
  // 零影响），仅供需要该窗口的验收剧本开启。
  const ttftRaw = Number(process.env['TAIJI_FAUX_TTFT_MS'] ?? '0')
  const ttftMs = Number.isFinite(ttftRaw) && ttftRaw > 0 ? ttftRaw : 0
  /**
   * TTFT 延迟流（惰性创建）：先等 delayMs 再创建真实流——producer 未启动，abort 信号可在
   * 窗口内落入（真实流的首个动作就是 signal.aborted 检查，命中即走 error 路径、不产
   * 'start' 事件）。仅推迟「流的创建」这一件事，流的全部事件与终态 result 原样转发。
   * （若只推迟首个事件的转发，producer 已全速跑完、delta 在队列里排队，延迟后一次性
   * 倾泻——达不到「回复尚未开始」的窗口效果。）
   */
  function streamSimpleWithTtft(model: Parameters<typeof core.streamSimple>[0], context: Parameters<typeof core.streamSimple>[1], options: Parameters<typeof core.streamSimple>[2]): AssistantMessageEventStream {
    const wrapped = createAssistantMessageEventStream()
    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, ttftMs))
      const real = core.streamSimple(model, context, options)
      try {
        for await (const event of real) wrapped.push(event)
        wrapped.end(await real.result())
      } catch {
        wrapped.end(await real.result().catch(() => undefined))
      }
    })()
    return wrapped
  }
  const baseStreamSimple: typeof core.streamSimple = ttftMs > 0 ? streamSimpleWithTtft : core.streamSimple
  // 待消费步骤下标 = core.state.callCount（core.stream 同步递增，与 pendingResponses.shift 同序；
  // compat 通道的调用同样计数，避免下标错位）
  const streamSimpleWithLatch: typeof core.streamSimple = (model, context, options) => {
    const stepIndex = core.state.callCount
    const real = baseStreamSimple(model, context, options)
    const latchName = steps[stepIndex]?.latch
    if (latchName === undefined) return real
    return latchStream(real, options?.signal, latchName, latchDir)
  }
  const streamSimple: typeof core.streamSimple = hasLatch ? streamSimpleWithLatch : baseStreamSimple
  const provider: Provider = createProvider({
    id: core.provider,
    auth: { apiKey: { name: 'Faux', resolve: async () => ({ auth: {} }) } },
    models: core.models,
    api: {
      stream: core.stream,
      streamSimple,
      fetchDeferred: core.fetchDeferred,
      cancelDeferred: core.cancelDeferred,
    },
  })
  // 双注册的第二处（见文件头「双注册」注释）：compat apiProviderRegistry 共享同队列
  registerApiProvider(
    { api: core.api, stream: core.stream, streamSimple: core.streamSimple },
    'taiji-faux-llm-ext',
  )
  asPiApi(pi).registerProvider(provider)
}
