/**
 * provider-live-sync —— pi 进程模型快照的**加载时同步**扩展。
 *
 * 问题（根因①）：pi 1.0.0 的可用模型集合冻结在 **spawn 时刻**——`set_model` 从
 * `session.modelRuntime.getAvailableSnapshot()` 解析（`dist/modes/rpc/rpc-mode.js`
 * case "set_model"），
 * 该快照建于 `ModelRuntime.create()` 的 refresh（`dist/core/model-runtime.js`
 * create 内 ModelConfig.load + rebuildProviders），
 * 而 pi 自身**没有文件 watcher、没有 refresh RPC**。于是「会话开着 → 在设置页新增 provider/
 * 模型/凭据 → 直接切到新模型」会报 `Model not found`（缺凭据与缺模型同文案），只能重开会话。
 *
 * 解法（加载时同步，一次性）：本扩展在 **session_start 时**调 pi 自己的
 * `ctx.modelRegistry.refresh({ allowNetwork: false })`——`ModelRuntime.refresh()`
 * 首行即 `ModelConfig.load(modelsPath)` **重读磁盘配置**，随后 `rebuildProviders()` 按新配置重组
 * （`dist/core/model-runtime.js` refresh），因此新增/删除 provider、模型与凭据都在会话加载时生效；
 * `allowNetwork:false` 走本地恢复相位并在任何凭据解析/入网前返回（pi-ai `dist/models.js`
 * runProviderRefreshPhase）——**零网络请求**。
 *
 * 两条刷新通道（同一同步链 `syncModelSnapshot`，不各写一份）：
 *   ① 会话加载时（`session_start`）——零网络刷新一次，新配置从这里生效；
 *   ② 按需触发（内部命令 `REFRESH_MODELS_COMMAND`）——runtime 在 `set_model` 失败后自愈、
 *      或设置页手动刷新模型列表成功后发送一次并等待完成回执；handler 先 `instancesBridge.reconcile()`
 *      对齐实例磁盘定义（含实例直拉增量模型），再执行零网络模型快照刷新。
 * 没有周期轮询、没有文件 watcher、没有可配置周期：周期化监视存储模拟实时属 ADR-0122
 * 禁止形态（活状态走订阅推送，存储只做恢复源），故原 2s 轮询已整体退役（CHANGELOG 0.4.0）。
 *
 * 第二个职责 = 实例注册（provider-instances 设计挂点）：taiji 的 provider 实例定义
 * （`<dataDir>/provider-instances.json`，runtime 唯一写方）经工厂期 `pi.registerProvider`
 * 注入，让同一内置 provider 多账号共存（凭据内存注入，不落 pi 文件）。注册与
 * session_start 对账实装在 `src/instances-bridge.ts`；模型集合取 pi 内置快照（后缀实例
 * 以显式 models 清单注册）。工厂期的实例注册只是排队（pi 加载期不校验），成败在
 * session_start 对账确认。
 *
 * [HISTORICAL] 「目录投喂」职责已于本轮删除：本扩展曾把 taiji 的模型目录缓存
 * （`<数据目录>/provider-catalog-overlay.json`）经 `pi.registerProvider(id, { models })`
 * 注入注册表。pi 的 extension 层是**映射替换**语义（`applyExtension` 走
 * `config.models.map`——实装锚点 dist/core/provider-composer.js:189-196，替换行在 :195），
 * 注入集即该 provider 的最终可见集合——于是用户在 models.json
 * 给同一内置 provider 手写的自定义模型被整体挤出执行视图，且按需刷新重读 models.json 后
 * 仍被替换（刷新救不回来）。删除依据（实机 A/B，pi 1.8.0；语义登记 PS-116）：pi 自身的内置 provider 已由
 * `withRemoteCatalog` 合并 pi.dev 目录（dist/core/model-runtime.js:88-95；RPC 模式启动后台刷新并落盘 `models-store.json`），
 * 目录独有模型无需本扩展补投；models.json 的自定义模型由 pi 自己的 `applyModelsJson` 追加
 * （dist/core/provider-composer.js:151-187，追加/同 id 覆盖在 :178-187），
 * 正是被注入挤掉的那一层。目录缓存仍归 taiji 用于设置页展示（runtime 读侧不变）。
 *
 * 安全护栏：models.json 缺失（读出 ENOENT）时**跳过刷新**——refresh 会重读磁盘、
 * 以「无 override 的空配置」重建可用集合，配置源缺失窗口内刷新会把一次坏写放大成
 * 用户自定义 provider 的真正丢失（引擎保留 spawn 期快照；文件写回后的下一次会话
 * 加载恢复同步）。catalog-only 安装（models.json 从未存在）spawn 快照本就无自定义
 * provider，跳过刷新无损失。
 *
 * 设计取舍（行为语义以本头注释为权威；术语见 docs/CONTEXT.md）：
 * - **不解析文件内容**：判定权全交 pi（pi 对 JSONC/BOM 的宽容与本扩展无关）。
 * - **错误可见性靠 pi 自己的诊断**：`refresh()` 只返回 `{aborted, errors}`，本退化类
 *   （models.json 解析失败 / schema 非法）实测 `errors.size=0`、`aborted=false`——**唯一有效判据是
 *   `ctx.modelRegistry.getError()`**（`dist/core/model-runtime.js:305-317` 合成 config error +
 *   per-provider composition error）。非空即原样落 ERROR 日志（不解析、不分类、不新增判定层）。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { REFRESH_MODELS_COMMAND } from "@zhushanwen/extension-protocol";
import { registerDeferredMethod } from "@zhushanwen/extension-protocol/host-bridge";
import { getLogger, setPiHandle } from "@zhushanwen/pi-ext-kit/logger";
import { injectProviderInstances } from "./instances-bridge.ts";

/** pi 的 models.json 授权源文件名（加载时同步的存在性护栏判据）。 */
const MODELS_JSON = "models.json";

/**
 * 日志出口 = @zhushanwen/pi-ext-kit/logger（logging-conventions.md 三层通道分类）。
 * pi 自身不捕获 extension 的 stderr——`process.stderr.write` 直写在独立 pi 用户形态下
 * 不落任何文件（taiji 托管形态的落盘链也只是 runtime rpc-client 转发），故不走 stderr：
 * - error（config 消失 / 引擎拒绝配置 / refresh 报错 / 同步异常）→ pi.appendEntry 持久化
 *   （session JSONL custom entry `provider-live-sync:log`，不进 LLM 上下文）+
 *   `TAIJI_AGENT_DEBUG=1` / `TAIJI_AGENT_EXT_LOG=1` 时文件日志（`<agentDir>/logs/`）；
 * - debug（同步的正常观察 `refreshing model snapshot`）→ 仅文件日志，默认 no-op
 *   （taiji 托管环境 runtime spawn 恒注入 `TAIJI_AGENT_EXT_LOG=1`，INFO 级落盘）。
 * 消息前缀 `[provider-live-sync]` 由 logger 按 extName 自动补（getLogger 名即前缀唯一来源）。
 */
const logger = getLogger("provider-live-sync");

/**
 * 进程级运行时槽（C-ext-06：Symbol.for + globalThis，防 jiti 多路径加载把状态分裂成多份）。
 */
const LIVE_SYNC_SLOT_KEY = "@zhushanwen/pi-provider.live-sync";
const LIVE_SYNC_SLOT_VERSION = 1;

type LiveSyncSlot = {
  version: number;
  /**
   * 最新 session 的 ctx（Host Bridge `models.refresh` 延迟方法的 ctx 来源）：延迟 handler 无
   * ctx 入参，读最近一次 session_start 的 ctx（同 host-bridge currentSession 范式）；首个
   * session_start 前为 undefined，handler 以 method_unavailable 明确失败（不静默吞）。
   */
  latestCtx: ExtensionContext | undefined;
};

function slot(): LiveSyncSlot {
  const key = Symbol.for(LIVE_SYNC_SLOT_KEY);
  const holder = globalThis as Record<string | symbol, unknown>;
  const existing = holder[key];
  if (typeof existing === "object" && existing !== null) {
    const rec = existing as LiveSyncSlot;
    if (rec.version === LIVE_SYNC_SLOT_VERSION) return rec;
  }
  const created: LiveSyncSlot = { version: LIVE_SYNC_SLOT_VERSION, latestCtx: undefined };
  holder[key] = created;
  return created;
}

/** models.json 是否存在：ENOENT → false；其它读错误（EACCES 等）按存在处理——此时刷新无害。 */
async function isModelsJsonPresent(): Promise<boolean> {
  try {
    await readFile(join(getAgentDir(), MODELS_JSON), { encoding: "utf8" });
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code !== "ENOENT";
  }
}

/** 零网络本地刷新 + 结果报告（`getError()` 全文是唯一有效判据，见模块头注释）。 */
async function refreshAndReport(modelRegistry: ExtensionContext["modelRegistry"]): Promise<void> {
  const result = await modelRegistry.refresh({ allowNetwork: false });
  // 有效判据 = getError() 全文（本退化类 errors.size/aborted 恒为空/假，见模块头注释）。
  const error = modelRegistry.getError();
  if (error) {
    // 不限定来源（models.json / auth.json / 实例注册集都可能被拒）：composition error 的
    // 归因在各自产生侧（实例注册侧见 instances-bridge.ts 的注册/跳过日志）。
    logger.error(`model config rejected by the engine: ${error}`);
  } else if (result.errors.size > 0 || result.aborted) {
    logger.error(`refresh finished with errors (aborted=${String(result.aborted)}, providers=${result.errors.size})`);
  }
}

/**
 * 同步链本体（`session_start` 与内部刷新命令**共用**，两条通道不各写一份）。
 *
 * 为什么必须共用而不是各写一份：这条链有两个护栏契约，任何一项在两条通道间漂移都会
 * 产生难归因的不一致——① models.json 缺失护栏（缺失时刷新会以空配置重建可用集合，
 * 把一次坏写放大成自定义 provider 真正丢失）；② 刷新必须 await 到完成（调用契约见下方
 * `registerCommand` handler 注释）。
 */
async function syncModelSnapshot(
  modelRegistry: ExtensionContext["modelRegistry"],
  trigger: string,
): Promise<void> {
  if (!(await isModelsJsonPresent())) {
    logger.debug(
      `${trigger} → refresh skipped: models.json absent (rebuilding from an empty config would `
      + "drop the user's custom providers; the engine keeps its spawn-time snapshot)",
    );
    return;
  }

  logger.debug(`${trigger} → refreshing model snapshot (local, no network)`);
  await refreshAndReport(modelRegistry);
}

export default function providerLiveSync(pi: ExtensionAPI): void {
  // 最早期注入 pi handle——上方 logger 的 error 通道（appendEntry）由此生效（session-reader 同款）。
  setPiHandle(pi);
  // 实例注册（provider-instances 设计挂点）：工厂期注册进 pi 的 pending 队列，
  // `createAgentSessionServices` 的 flush 早于 `--model` 解析。返回 null = 非 taiji 托管
  // 环境（R1），对账整条不挂。
  const instancesBridge = injectProviderInstances(pi);

  pi.on("session_start", async (_event, sessionCtx) => {
    // Host Bridge models.refresh 延迟方法的 ctx 源（见 slot 内 latestCtx 注释）
    slot().latestCtx = sessionCtx;
    try {
      // 实例对账先行（删除 / 停用 / 改字段的实例在此 unregister 或重注册）。
      if (instancesBridge !== null) instancesBridge.reconcile();

      // 共用同步链（models.json 缺失护栏 → 零网络刷新）。
      await syncModelSnapshot(sessionCtx.modelRegistry, "session start");
    } catch (err) {
      // 同步失败不阻断会话启动：下次 session_start 重试。
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`session-start sync failed: ${message}`);
    }
  });

  /**
   * 按需刷新内部命令（runtime 侧 `set_model` 失败后的自愈链触发点，命令名单源 =
   * `@zhushanwen/extension-protocol` 的 `REFRESH_MODELS_COMMAND`）。
   *
   * **handler 必须 `await` 刷新完成**（而非 `void` 异步）：这项不是风格选择，是整条自愈链的
   * 正确性前提——pi 的 `prompt` RPC 回执由 `preflightResult` 在扩展命令 handler **返回之后**
   * 才发出（`dist/modes/rpc/rpc-mode.js` `case "prompt"` + `dist/core/agent-session.js`
   * `prompt()` 内 `await this._tryExecuteExtensionCommand(text)`）。因此 runtime 侧
   * `await sendSystemCommand(...)` 的 'sent' 语义是「handler 已返回」——刷新相对回执的先后序
   * 由这个 await 保证；若改成 fire-and-forget，回执会在刷新开始前就发出去，runtime 随即
   * 重试 `set_model` 仍会失败——整个自愈退化为赌博。
   *
   * **'sent' 不等价于「刷新已完成」**：handler 体内失败（`modelRegistry.refresh` reject 等
   * 异常）被下方 try/catch 收容进扩展自身日志。不收容的话，pi 对 handler 抛错的处理是
   * emitError 后仍 `return true` 判 handled（`dist/core/agent-session.js`
   * `_tryExecuteExtensionCommand`）——异常只落 pi 的 extension error 事件、回执照发，
   * 扩展日志通道反而无痕。收容后失败形态 = 'sent' 照常 + `host-triggered refresh failed`
   * ERROR 日志；runtime 侧重试 `set_model` 即事后校验（不新增刷新后校验 RPC，ADR-0122）。
   *
   * 实例对账同步（设置页单 provider 手动刷新模型列表的生效通道）：handler 在刷新快照前先执行
   * `instancesBridge.reconcile()`——实例落盘增量（`discoveredModels` 等）指纹变化经 unregister+register
   * 立即重注册进 pi，随后零网络快照刷新收敛整体模型集。这也让 `set_model` 失败自愈场景顺带对齐实例磁盘态。
   *
   * 不做的事（划界）：不联网（恒 `allowNetwork:false`，本包的零网络语义不因这条新通道破例）、
   * 不写任何持久化报告 entry（这是高频自愈路径，落 session JSONL 会污染会话）。
   */
  /**
   * 宿主触发刷新的唯一执行体（`__taiji_refresh_models__` 内部命令与 Host Bridge
   * `models.refresh` 延迟方法共用——禁止第二套逻辑）：await 刷新落定 + 失败收容进
   * 扩展自身日志（与 session_start 通道同款收容，见上方命令注释）。
   */
  const runHostTriggeredRefresh = async (modelRegistry: ExtensionContext["modelRegistry"]): Promise<void> => {
    try {
      // 实例对账先行（设置页手动刷新模型列表 / set_model 自愈通道均经此对账实例磁盘增量），
      // 随后零网络刷新快照收敛整体模型集（主侧 instancesBridge.reconcile 语义，收容于同一 try）。
      if (instancesBridge !== null) instancesBridge.reconcile();
      await syncModelSnapshot(modelRegistry, "host-triggered refresh");
    } catch (err) {
      // 吞错不抛：pi 对 handler 抛错仍判 handled（'sent' 照发），异常须落扩展自身日志
      // 才可查（与上方 session_start 通道同款收容）。
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`host-triggered refresh failed: ${message}`);
    }
  };

  pi.registerCommand(REFRESH_MODELS_COMMAND, {
    description: "Internal: reload the model snapshot from disk (host-triggered when a model switch hits a stale engine snapshot)",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      await runHostTriggeredRefresh(ctx.modelRegistry);
    },
  });

  // Host Bridge `models.refresh` 方法提供者（延迟登记）：与上方内部命令同一执行体
  // （runHostTriggeredRefresh——同步链与收容语义逐字一致，禁止第二套逻辑），host-bridge
  // 扩展在通道 READY 后经 installDeferredMethods 消费本登记。runtime 调用方（set_model
  // 失败自愈链）依赖「handler 已返回 = 刷新已落定」的先后序——桥接 RPC 同样等 handler
  // 返回才回帧，语义与命令通道等价。handler 无 ctx 入参，读最近一次 session_start 的
  // ctx（slot().latestCtx）；首个 session_start 前到达 = method_unavailable 明确失败。
  registerDeferredMethod("provider-live-sync", "models.refresh", async () => {
    const ctx = slot().latestCtx;
    if (ctx === undefined) {
      throw Object.assign(
        new Error("models.refresh: no session context yet (session_start has not fired)"),
        { code: "method_unavailable" },
      );
    }
    await runHostTriggeredRefresh(ctx.modelRegistry);
    return { refreshed: true };
  });
}
