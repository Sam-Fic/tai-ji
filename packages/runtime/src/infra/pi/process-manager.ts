import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter as pathDelimiter, dirname, join } from 'node:path'
import { execSync } from 'node:child_process'
// 临时 id 生成走 core 唯一入口（禁直调 crypto.randomUUID，secure context/Node 版本防御）
import { randomUuid } from '@taiji/core/utils/random-uuid'
import { RpcClient, type RpcClientOptions } from './rpc-client.js'
import { findHolderInstance, holderMode, listHolderInstances, type HolderInstanceInfo } from './holder-process.js'
import { getConfigDir } from './pi-paths.js'
import { assertPiSessionFile } from './session-attach-assert.js'
import type { IProcessManager } from '../../services/ports/pi-engine.js'
import { SETTINGS_CORRUPTED, errorWithCode, toErrorMessage } from '../../utils/errors.js'
import { isPackaged } from '../../utils/runtime-env.js'
import { buildOutboundChildEnv } from '../spawn-env.js'
import { getHostBridgeRuntime } from '../host-bridge/dispatch.js'
import { ChannelRpcError } from '@zhushanwen/extension-protocol/host-bridge'
// E-2（subagent-realtime-channel §4.2/§4.4）：findPiExecutable 抽出为共享函数
// （引擎受托 spawn 真实 pi 复用同一决策链），原调用点行为零变化。
import { findPiExecutable } from './find-pi-executable.js'
import {
  buildCompiledExtensionsEnv,
  readCompiledBundleInfo,
  resolveBundledExtensionsRoot,
  transformCompiledSpawnOptions,
} from './compiled-bundle.js'
import { getCrashLog } from '../crash-log.js'
// agent-dir-bridge：设置页 agent 扫描目录注入（同漏斗，六处 spawn 一处生效；
// 同层 infra/pi discovery-store——discovery.json SSOT 读 + env 组装单源）
import { getDiscoveryAgentDirsSpawnEnv } from './discovery-store.js'
// pi 会话启动门禁的损坏判定单点（用户终裁 fail-fast）：getSettingsCorruption 每次
// 调用现查（raw 预检不经 JsonStore，检测动作自身不触发改名），保证「改坏 → 拒绝 →
// 修复 → 放行」全程无需重启 runtime。
import { getSettingsCorruption } from './pi-settings-store.js'
// tee 树生命周期 SSOT（infra/logger.ts）：短命 pi 的 id 前缀 + 树回收（族③根因修复，
// W3.5 / E-21）——与 createPiSessionLog / migratePiSessionLogTree 同模块，路径推导
// 单点（dataDirRoot + getSessionStoreDir）
import { EPHEMERAL_SESSION_ID_PREFIX, removeEphemeralSessionTree } from '../logger.js'

interface ManagedProcess {
  client: RpcClient
  cwd: string
}

/** semver 数值三元组（x.y.z）匹配：三段纯数字即可（不校验前导零/预发布后缀——
 *  这里是展示/记录用途的版本提取，非依赖比较，宽松形态足够）。 */
const SEMVER_RE = /(\d+\.\d+\.\d+)/

/**
 * 解析 `pi --version` stdout 为 piVersion（纯函数，官方 Pi / Pi-Bolt 分发双格式兼容）。
 *
 * 解析优先级：
 * 1. Pi-Bolt 分发格式（`Pi-Bolt <boltVersion>, Pi <piVersion>, darwin-arm64, JIT off`）——
 *    优先提取 `Pi <x.y.z>` 中的**上游 Pi 版本**：app.info.piVersion 的语义是 pi 版本而非
 *    bolt 分发版本（版本锚点、升级判断、诊断归因全部锚 pi 上游），首个 semver 是
 *    1.7.4（bolt 版本）不能直接采信；`Pi-Bolt` 前缀因 `Pi` 后跟 `-` 非空白不会被本分支误命中。
 * 2. 官方输出（`1.12.0`，可能含前后空白/多行）——取首个合法 semver。
 * 3. 无合法 semver：非空输出返回 trim 后原文（保持旧 `.trim()` 行为——未知格式的原始
 *    文本对展示/诊断仍可见，不静默吞）；空输出返回空串（getPiVersion 的
 *    `|| 'unknown'` 兜底契约不变）。
 */
export function parsePiVersion(stdout: string): string {
  const text = stdout.trim()
  const boltPi = /Pi\s+(\d+\.\d+\.\d+)/.exec(text)
  if (boltPi) return boltPi[1] as string
  const semver = SEMVER_RE.exec(text)
  if (semver) return semver[1] as string
  return text
}

/** spawn 失败转译：可识别的 spawn/ENOENT 类失败换成带恢复指引的可操作错误，其余原样透传。
 *  刻意用字符串匹配（非 isEnoent）：这里要同时捕获 spawn ENOENT 与子进程 spawn
 *  失败两类错误（后者不一定是带 .code 的 errno），D20 的结构化 isEnoent 不适用。 */
function rethrowSpawnFailure(e: unknown, piPath: string): never {
  const msg = toErrorMessage(e)
  if (msg.includes('spawn') || msg.includes('ENOENT')) {
    if (isPackaged()) {
      throw new Error(
        `Failed to start bundled pi process. The application installation may be corrupted. `
        + `Attempted binary: ${piPath}. Original error: ${msg}`,
      )
    }
    throw new Error(
      `Failed to start pi process. Ensure pi is installed globally (npm i -g @earendil-works/pi-coding-agent). `
      + `Searched: PATH, ~/.nvm/versions/*/bin/pi, /usr/local/bin/pi. `
      + `Original error: ${msg}`,
    )
  }
  throw e
}

/**
 * Manages pi subprocess lifecycles. Each session gets its own
 * isolated pi process spawned via `pi --mode rpc`.
 */
export class ProcessManager implements IProcessManager {
  private processes = new Map<string, ManagedProcess>()
  private clientToId = new Map<RpcClient, string>()
  private exitCallbacks = new Set<(sessionId: string, code: number | null, stderr: string) => void>()
  private piPath: string | null = null
  private piPathPromise: Promise<string> | null = null
  private piVersionCache: string | null = null
  private readonly heldResumes = new Map<string, number>()

  constructor(
    private readonly projectRoot: string,
    private readonly hooks?: {
      /** pi 进程 spawn 完成、映射落位后回调（Host Bridge 主主体登记 + bootstrap 下发） */
      onClientStarted?: (client: RpcClient) => void
      /** 主动销毁（destroySession）回调——exit 回调被抑制，Host Bridge 撤销主体走此口 */
      onClientDestroyed?: (client: RpcClient) => void
    },
  ) {
  }

  /**
   * 获取或解析 pi 可执行文件路径（成功值缓存一次；失败不 pin，下次调用重新探测）。
   */
  private getPiPath(): Promise<string> {
    if (this.piPath) return Promise.resolve(this.piPath)
    if (this.piPathPromise) return this.piPathPromise
    this.piPathPromise = Promise.resolve().then(() => {
      const resolved = findPiExecutable(this.projectRoot)
      this.piPath = resolved
      if (resolved !== 'pi') {
        console.log(`[process-manager] using pi at: ${resolved}`)
      } else {
        console.warn('[process-manager] pi not found in common locations, relying on PATH')
      }
      return resolved
    })
    // RT-2#5：失败复位（防御性，审查 D 裁决按防御深度实施而非恢复语义）——
    // findPiExecutable 的唯一抛出点是 packaged 态内置二进制缺失（findPackagedPi，
    // 确定性失败，重启前不会自愈），复位并不承诺「用户装好 pi 后无需重启」；它保证的是
    // 若未来探测链新增瞬态失败源（如目录扫描的 stat EIO），失败不被 pin 成进程生命周期
    // 内永久 rejected（与 getPiVersion 同族口径：那边成功值永久缓存、失败每次重探，这边
    // 成功路径本就永久缓存，失败复位后下次调用重新探测）。catch 分支吞掉本衍生 promise
    // 的 rejection（防 unhandled）——原始 rejection 仍由持有 this.piPathPromise 的调用方消费。
    this.piPathPromise.catch(() => {
      this.piPathPromise = null
    })
    return this.piPathPromise
  }

  /**
   * 探测 pi 版本（首次调用 execSync，后续读缓存）。失败返回 'unknown'。
   *
   * 缓存语义：成功值永久缓存；失败不缓存——每次调用重新探测（pi 缺失/装好后版本
   * 即时反映，不做时间窗负缓存）。
   *
   * execSync 输出经 parsePiVersion 规范化（官方 `1.12.0` 与 Pi-Bolt 分发行
   * `Pi-Bolt 1.7.4, Pi 1.12.0, ...` 双格式，取上游 Pi 版本）后缓存，缓存值恒为 semver。
   */
  async getPiVersion(): Promise<string> {
    if (this.piVersionCache) return this.piVersionCache
    try {
      const piPath = await this.getPiPath()
      const cmd = piPath !== 'pi' ? `"${piPath}" --version` : 'pi --version'
      const output = execSync(cmd, {
        encoding: 'utf-8',
        timeout: 5_000,
        // C-proc-09：出站契约构建器组装 env（pi --version 只读探测，白名单基座保留 PATH/HOME）
        env: buildOutboundChildEnv({ parentEnv: process.env }),
      })
      this.piVersionCache = parsePiVersion(output) || 'unknown'
      return this.piVersionCache
    } catch (e) {
      console.warn('[process-manager] failed to detect pi version:', e)
      return 'unknown'
    }
  }

  /**
   * pi 会话启动门禁（用户终裁 fail-fast，2026-10-05）：settings.json 损坏时不允许启动 pi。
   *
   * 检测单点 getSettingsCorruption()（pi-settings-store）每次现查（无缓存）——settings.json
   * 是 taiji/pi/用户三方共享的核心配置，可能在任意时刻被改坏（手工编辑是一等场景）；
   * 现查保证「同进程内先拒后修再放行」无需重启。
   *
   * 插入点语义：
   * - createSession 是 pi 进程 spawn 的**唯一入口**——会话创建（lifecycle.createNew）、
   *   恢复（spawnRestoreClient，覆盖 session.restore RPC / 崩溃自动重生 respawn /
   *   惰性恢复 ensureActive / 重启 reattach）、fork（switch_session 重 spawn 形态）、
   *   短命 pi（withEphemeralPi，非活跃 session 改名等一次性附着）全部汇入此处，
   *   单点门禁结构性覆盖全部 spawn 形态，无需各入口逐个插检查。
   * - 位置在一切副作用之前（含旧进程 destroySession）：损坏时零副作用直接拒绝，
   *   已运行会话不经此入口、不受影响（「只拦新 spawn」语义）。
   * - 错误信封：errorWithCode(SETTINGS_CORRUPTED) 经 transport 中央 catch 透传为
   *   error envelope（code + message，与 MODEL_NOT_CONFIGURED 同通路）；restore 链
   *   经既有 catch 收敛为 RESTORE_FAILED（message 原样保留）。
   */
  private assertSettingsReadableForSpawn(): void {
    const corruption = getSettingsCorruption()
    if (!corruption.corrupted) return
    const copyHint = corruption.corruptCopyPath
      ? ` The damaged original was preserved at ${corruption.corruptCopyPath}.`
      : ''
    throw errorWithCode(
      `Cannot start pi session: settings.json is corrupted (${corruption.filePath}).`
      + copyHint
      + ' Fix or delete the file, then retry; no restart is needed.',
      SETTINGS_CORRUPTED,
    )
  }

  /**
   * Spawn a new pi subprocess for the given session.
   * If a process already exists for this sessionId it is killed first.
   */
  /** startup reattach 的 hello 查询结果在此登记，restore 的 createSession 消费一次。 */
  primeHolderResume(sessionId: string, instance: HolderInstanceInfo): void {
    this.heldResumes.set(sessionId, instance.instanceId)
  }

  async createSession(sessionId: string, cwd: string, options?: RpcClientOptions): Promise<RpcClient> {
    // pi 会话启动门禁（见方法上方 JSDoc）：损坏时零副作用拒绝，进程未 spawn。
    this.assertSettingsReadableForSpawn()

    if (this.processes.has(sessionId)) {
      await this.destroySession(sessionId)
    }

    const piPath = await this.getPiPath()
    // Pi-Bolt AOT bundled 装配（compiled-bundle）：piPath 同目录 build-info.json 判定为
    // bundled 且 staged extensions 根在场才转换 spawn 参数与注入 env；任一缺失保持
    // 磁盘 --extension/--skill 原语义（零行为变化）。
    const compiled = this.resolveCompiledSpawnOptions(piPath, options)
    const injectionEnv = this.buildSpawnInjectionEnv(piPath, cwd, compiled?.extensionsRoot)
    const held = await this.resolveHeldInstance(sessionId, options)
    // compiled 转换结果后置覆盖 options 的同名键：RpcClient 内 buildPiMainAgentArgs 与
    // recordSpawnMarkers 均读 this.options（本处合并产物），args 与 markers 自动一致。
    const client = new RpcClient({ cwd, ...options, ...(compiled ? { skillPaths: compiled.skillPaths, extensionPaths: compiled.extensionPaths } : {}), sessionId, holderSessionId: sessionId, holderInstanceId: held?.instanceId ?? options?.holderInstanceId, env: { ...injectionEnv, ...options?.env }, piCommand: piPath !== 'pi' ? piPath : undefined })
    try {
      await client.start()
    } catch (e) {
      rethrowSpawnFailure(e, piPath)
    }

    // Listen for unexpected exits to notify upper layer.
    // onExit 返回的 unsubscribe 刻意不持有：client 生命周期与 Map 条目一致，
    // intentional destroy 由下方 clientToId 无条目检查覆盖，无需显式解绑。
    client.onExit((code, stderr) => {
      // 反查当前 id：闭包捕获的 sessionId 在 rekey 后过期（create 路径 tempId → piSessionId），
      // 用 has(capturedId) 检查会在 rekey 后误判「已被清理」→ 死亡通知整条丢失（僵尸 session 根因）。
      // clientToId 与 processes 由 createSession/destroySession/rekey 成对维护，执行时反查天然同步。
      const currentId = this.clientToId.get(client)
      // clientToId 无条目 = 已被 destroySession 清理（intentional destroy），跳过通知
      if (currentId === undefined) return
      // D5①（session-dead-structural-fixes）：kill 路径全量日志 K8——异常退出收敛的观测点：
      // 走到此处 = pi 进程自发退出（intentional destroy 已被上方 clientToId 无条目检查拦截），
      // 记录退出码与收敛链，供事后从 exit 143 类死亡回溯发起方。
      console.warn(`[process-manager] session ${currentId} process exited unexpectedly (code: ${code}) (kill_source=exit_converge | who: pi exited on its own (crash / external kill), not an intentional destroy | chain: exit event -> exitCallbacks -> upper onSessionExit convergence (persist stopped + occupancy reset + session.exited))`)
      this.processes.delete(currentId)
      this.clientToId.delete(client)
      // MF-6：意外退出同样触发撤销钩子（与 destroySession 对齐）——hostBridge.detachMain
      // 撤销票据/binding，防止死 RpcClient 闭包长期占用 mainTargets 与票据残留可重连。
      try {
        this.hooks?.onClientDestroyed?.(client)
      } catch (e) {
        // 降级策略：撤销钩子失败不阻断意外退出收敛链（票据/binding 残留可由下次 attach 覆盖）
        console.warn('[process-manager] onClientDestroyed hook failed on unexpected exit:', toErrorMessage(e))
      }
      // 命名消歧：this.exitCallbacks 是 ProcessManager 的 Set<(sessionId, code, stderr) => void>
      // （上层多播，process-manager.ts:123），与 RpcClient.exitCallbacks（Set<(code, stderr) => void>）
      // 是不同类、不同签名的同名字段
      // [code-harden RT-4#1] 逐回调隔离：单 listener 异常只降级日志，不阻断其余 listener
      //（上层 onSessionExit 收敛链依赖多播必达，任一回调抛错曾会连坐整组通知丢失）。
      for (const cb of this.exitCallbacks) {
        try {
          cb(currentId, code, stderr)
        // eslint-disable-next-line taste/no-silent-catch -- 逐回调隔离（RT-4#1）：单 listener 异常降级日志，多播其余 listener 必达
        } catch (e) {
          console.error(`[process-manager] session ${currentId} exit callback failed:`, toErrorMessage(e))
        }
      }
    })

    this.processes.set(sessionId, {
      client,
      cwd,
    })
    this.clientToId.set(client, sessionId)
    try {
      this.hooks?.onClientStarted?.(client)
    } catch (e) {
      // 桥装配失败不阻断 spawn（legacy 兼容模式仍可运行），诊断留痕后继续
      console.warn('[process-manager] onClientStarted hook failed:', toErrorMessage(e))
    }

    return client
  }

  /**
   * Pi-Bolt AOT bundled 装配解析（compiled-bundle）：piPath 同目录 build-info.json 判定为
   * bundled（mode=bundle + 非空 plugins）且 staged extensions scope 根在场时，把 options
   * 的磁盘 extensionPaths（scope 根内一层包目录且命中 plugins）改写为 `builtin:<pkg>` 并
   * 收集命中包的 pi.skills；否则返回 undefined = 零行为变化。
   *
   * bundled 判定成立但 staged 根缺失（打包漏拷 extraResources / dev 树不完整）：warn 带
   * 恢复提示后返回 undefined，不阻断 spawn——磁盘路径原语义（宁可绕过 AOT / 重复加载，
   * 不丢会话启动），由 warn 把异常形态留在诊断面。
   */
  private resolveCompiledSpawnOptions(piPath: string, options?: RpcClientOptions): {
    skillPaths?: string[]
    extensionPaths?: string[]
    extensionsRoot: string
  } | undefined {
    const bundleInfo = readCompiledBundleInfo(piPath)
    if (!bundleInfo) return undefined
    const packaged = isPackaged()
    const extensionsRoot = resolveBundledExtensionsRoot(this.projectRoot, packaged)
    if (!extensionsRoot) {
      const expected = packaged
        ? join(this.projectRoot, 'extensions', '@zhushanwen')
        : join(this.projectRoot, 'resources', 'extensions', '@zhushanwen')
      console.warn(
        `[process-manager] pi binary is Pi-Bolt bundled (plugins: ${bundleInfo.plugins.join(', ')}) `
        + `but staged extensions dir is missing (expected ${expected}) — disk --extension paths kept as-is `
        + `(bypasses AOT / double-loads builtin extensions). Restore the staged extensions tree `
        + `(${packaged ? 'electron-builder extraResources output' : 'prepare-builtin-extensions stage'}) and retry.`,
      )
      return undefined
    }
    const transformed = transformCompiledSpawnOptions(
      { skillPaths: options?.skillPaths, extensionPaths: options?.extensionPaths, noSkills: options?.noSkills },
      { bundleInfo, extensionsRoot },
    )
    return { skillPaths: transformed.skillPaths, extensionPaths: transformed.extensionPaths, extensionsRoot }
  }

  /**
   * spawn 注入 env 组装。键序即覆盖优先级：
   * DATA_DIR < PATH 补齐 < bundled 扩展根（compiled），
   * 调用方 options.env 最终覆盖。
   *
   * - PATH：pi 可执行文件所在目录前置（spawn('pi', ...) 解析）。
   * - TAIJI_AGENT_DATA_DIR 显式注入：pi 主会话进程内的 extension（subagent-workflow
   *   engine 层运行日志/隔离池）需要与 runtime 同源的 dataDir。dev 模式下 Electron
   *   已设置该 env、经 TAIJI_ 白名单透传成立；prod 默认路径（~/.taiji）下 runtime
   *   进程 env 没有该变量（shared getDataDir 缺省时不写 env），透传链断——故此处
   *   用 getConfigDir()（读同一 env + 同一缺省）显式补齐。
   * - B3 出站注入组（docs/architecture/env-propagation-boundary.md §5-U3）：本对象经
   *   RpcClientOptions.env 传入，由 rpc-client start() 的 buildOutboundChildEnv 作为
   *   extras 在过滤基座之上整体覆盖。PI_CODING_AGENT_DIR 由 rpc-client 在构建器输出之上追加。
   * - compiled 扩展根（Pi-Bolt AOT bundled，compiled-bundle）：TAIJI_EXTENSIONS_ROOT =
   *   staged 扩展 scope 根，编译态扩展读该 env 做烘焙资源路径的运行时 fallback；
   *   仅 bundled 二进制 + staged 根双在场时注入。
   */
  private buildSpawnInjectionEnv(piPath: string, cwd?: string, compiledExtensionsRoot?: string): Record<string, string> {
    const piDir = piPath !== 'pi' ? join(piPath, '..') : undefined
    const pathEnv: Record<string, string> = {}
    if (piDir) {
      pathEnv.PATH = `${piDir}${pathDelimiter}${process.env.PATH ?? ''}`
    }
    // agent-dir-bridge：设置页「子代理 → 加载路径」目录（JSON 数组 env，pi 壳读后追加
    // user-discovery/project-discovery 两发现根）。cwd 缺省不注入（调用方无 cwd 语义时
    // 两发现根退化为 pi 默认，与不传一致）。
    const discoveryAgentDirsEnv = cwd ? getDiscoveryAgentDirsSpawnEnv(cwd) : {}
    const compiledExtensionsEnv = compiledExtensionsRoot !== undefined
      ? buildCompiledExtensionsEnv(compiledExtensionsRoot)
      : {}
    return {
      TAIJI_AGENT_DATA_DIR: getConfigDir(),
      ...pathEnv,
      ...discoveryAgentDirsEnv,
      ...compiledExtensionsEnv,
    }
  }

  /**
   * holder 实例归属解析（startup reattach 的 hello 查询结果优先）：
   * primeHolderResume 登记的实例先登记先消费（消费一次即删）；未登记时按 holder 模式
   * 向 holder 查询本 sessionId 的实例（非 holder 模式 / 空 sessionId 不查）。
   */
  private async resolveHeldInstance(sessionId: string, _options?: RpcClientOptions): Promise<{ instanceId: number } | undefined> {
    const primedInstanceId = this.heldResumes.get(sessionId)
    this.heldResumes.delete(sessionId)
    if (primedInstanceId !== undefined) return { instanceId: primedInstanceId }
    if (holderMode() !== 'holder' || !sessionId) return undefined
    return findHolderInstance(await listHolderInstances(process.env.TAIJI_RUNTIME_ID ?? `runtime-${process.pid}`), sessionId)
  }

  /**
   * W11（数据源治理）：短命 pi 附着指定 session 文件执行一次性 RPC，用后即毁
   * （spawn → switchSession 附着 → fn(client) → 销毁）。
   * session JSONL 的唯一写方是 pi——fn 内 RPC（如 setSessionName）由 pi 自身落盘。
   * spawn 失败 / fn 抛错一律 rethrow，调用方保留旧值可重试。
   * 就绪等待墙钟（EPHEMERAL_READY_TIMEOUT_MS 5s race）已随 ADR-0122 防御机制清查退役。
   *
   * @param sessionFile 目标 session JSONL 绝对路径（须已存在；不存在时 switchSession
   *                    由 pi 报错，走同一失败路径）
   * @param fn          就绪后在附着 client 上执行的一次性操作
   */
  async withEphemeralPi<T>(sessionFile: string, fn: (client: RpcClient) => Promise<T>): Promise<T> {
    // spawn cwd 只影响 pi 初始（弃用）会话的上下文，不影响 switchSession 后的目标
    // session；取 sessions 目录（文件所在处，扫描结果保证存在）——目标 session 自身
    // header 的 cwd 死路径场景由调用方处理（renameSession 非活跃分支附着前 F3 归一化
    // cwd fallback，p1p4-closure W1；restoreSession 同款），与本入口无关。目录竞态消失时
    // 兜底 homedir，让失败落在 switchSession（pi 报「文件不存在」）而非 spawn ENOENT。
    const spawnCwd = existsSync(dirname(sessionFile)) ? dirname(sessionFile) : homedir()
    const ephemeralId = `${EPHEMERAL_SESSION_ID_PREFIX}${Date.now()}-${randomUuid()}`
    const client = await this.createSession(ephemeralId, spawnCwd)
    try {
      await client.switchSession(sessionFile)
      // W2（restore-fork-attach-fix F4）：附着必断言（I1）。withEphemeralPi 附着本就是
      // 真实文件、天然通过；接线它使「附着必断言」成为无例外结构（设计文档 D4），
      // 新附着调用点照抄即得检查。
      await assertPiSessionFile(client, sessionFile, `withEphemeralPi(${sessionFile})`)
      return await fn(client)
    } finally {
      await this.destroySession(ephemeralId)
      // 族③根因修复（W3.5 / E-21）：回收本方法自建的 tee 树。短命 pi 从不 rekey，
      // createSession → tee 落的 `<root>/<ephemeralId>/logs/pi-<date>.jsonl`（**非空**
      // 树，开工前实证①确认该残留形态）在 destroySession 后永久残留——删除会话只回收
      // 真实 id 树，ephemeral 树无人认领。树整体由本附着自建（id 现场生成、全局唯一，
      // 无兄弟域共享），删除逻辑与 ephemeral- 前缀 fail-safe 在 logger（tee 树生命周期
      // 的 SSOT：createPiSessionLog / migratePiSessionLogTree 同模块）。
      removeEphemeralSessionTree(ephemeralId)
    }
  }

  /**
   * Kill the pi subprocess for a session.
   */
  async destroySession(sessionId: string): Promise<void> {
    const proc = this.processes.get(sessionId)
    if (!proc) return
    // D1 运行日志（crash-forensics §3.3 D1 写入点矩阵 shutdown 行）：pi 计划内终止在杀链发起处
    // 与杀链动作同点双写（reason=planned——附录 A #16 以这些 kill 发起事件的时间窗排除
    // 计划内 SIGTERM）。不能挂 exit handler：本方法已先行删 processes/clientToId，exit 回调
    // 反查无条目静默返回（抑制语义），挂错点事件永不产生（与 deleted 行同机理）。
    // `!proc` 检查天然幂等去重：重复调用/无条目不产生事件。destroyAll 逐 session 经本方法
    // 到达同一挂点，无需单独双写。append 为 fire-and-forget，不阻塞杀链。
    getCrashLog().append({ layer: 'pi', event: 'shutdown', reason: 'planned', sessionId })
    // Remove from maps first to prevent exitCallback from triggering,
    // but keep a reference so we can kill after removal.
    // kill() 成功路径（signal-delivered / already-dead）resolve；失败（进程仍活，
    // 如 EPERM）reject KillSignalError——客户端已进 kill-failed 终态（pending 已
    // rejectAll），此处 catch 后继续收尾并留 LEAK-RISK 上报，孤儿进程交宿主/用户处置。
    // 幂等：Map 无条目时（并发 deleteSession / 强杀分支已先行）静默跳过，不重复 kill。
    this.processes.delete(sessionId)
    this.clientToId.delete(proc.client)
    try {
      this.hooks?.onClientDestroyed?.(proc.client)
    } catch (e) {
      // 撤销钩子失败不阻断 kill 链（进程清理必须继续），诊断留痕后继续
      console.warn('[process-manager] onClientDestroyed hook failed:', toErrorMessage(e))
    }
    try {
      await proc.client.kill()
    // eslint-disable-next-line taste/no-silent-catch -- kill failure (process still alive) is an environment error: session cleanup must proceed, orphan risk logged below
    } catch (e) {
      console.warn(`[process-manager] [PROCESS-LEAK-RISK] kill failed for session ${sessionId}:`, toErrorMessage(e))
    }
  }

  /**
   * Get the RpcClient for a session (or undefined if not running).
   */
  getClient(sessionId: string): RpcClient | undefined {
    return this.processes.get(sessionId)?.client
  }

  /** Get session ID by client instance (O(1) reverse lookup). */
  async callPiBridge(
    sessionId: string,
    method: string,
    params?: unknown,
  ): Promise<{ ok: true; value: unknown } | { ok: false }> {
    const runtime = getHostBridgeRuntime()
    if (runtime === undefined) return { ok: false }
    // MF-7：连接不存在 → {ok:false}（pre-send fallback 合法窗口）；连接存在但 handlers
    // 未 ready（switch_session 空窗）→ waitForHandlersReady 挂起等新代际事件（不超时，
    // ADR-0190），不再 waitReady:false 旁路——空窗期调用挂起而非静默回退旧命令链。
    const pid = runtime.mainProcessInstanceIdForSession(sessionId)
    if (pid === undefined) return { ok: false }
    try {
      const value = await runtime.callPiForSession(sessionId, method, params)
      return { ok: true, value }
    } catch (e) {
      // pre-send 失败（连接断/未 ready 被撤销）= 未发帧，安全回退 legacy（{ok:false}）；
      // 其余（已发帧后失败）原样上抛——明确失败不回退双发。
      if (e instanceof ChannelRpcError && e.outcome === 'not_sent') return { ok: false }
      throw e
    }
  }

  getSessionIdByClient(client: RpcClient): string | undefined {
    return this.clientToId.get(client)
  }

  hasClient(sessionId: string): boolean {
    return this.processes.has(sessionId)
  }

  /**
   * Kill all managed subprocesses.
   */
  async destroyAll(): Promise<void> {
    const ids = Array.from(this.processes.keys())
    // D5①（session-dead-structural-fixes）：kill 路径全量日志 K6——批量销毁含调用源与信号链
    //（仅实际有进程时打，空表 shutdown 空转零信息量不打）。
    if (ids.length > 0) {
      console.warn(`[process-manager] destroyAll killing ${ids.length} session(s) [${ids.join(', ')}] (kill_source=destroy_all | who: runtime shutdown / sessionService.destroyAll | chain: fan-out per-session SIGTERM destroy)`)
    }
    await Promise.allSettled(ids.map(id => this.destroySession(id)))
  }

  /** Check if the subprocess for a session is still running. */
  isAlive(sessionId: string): boolean {
    const proc = this.processes.get(sessionId)
    return !!proc && !proc.client.exited
  }

  /** Rekey a process entry after learning the real session ID. */
  rekey(oldId: string, newId: string): void {
    const entry = this.processes.get(oldId)
    if (!entry) return
    this.processes.delete(oldId)
    this.processes.set(newId, entry)
    this.clientToId.set(entry.client, newId)
    // [session-store-layout-inversion D5 补] tee 随 rekey 迁移（tempId 树 → 真实 id 树）：
    // 只换进程表键会让 turn 输出留在 tempId 树成孤儿（删除会话只回收真实 id 树）。
    entry.client.retargetSessionLog(newId)
  }

  /** Register a callback for when a session's process exits unexpectedly. Returns unsubscribe function. */
  onSessionExit(callback: (sessionId: string, code: number | null, stderr: string) => void): () => void {
    this.exitCallbacks.add(callback)
    return () => { this.exitCallbacks.delete(callback) }
  }

  /** Number of active processes. */
  get size(): number {
    return this.processes.size
  }
}
