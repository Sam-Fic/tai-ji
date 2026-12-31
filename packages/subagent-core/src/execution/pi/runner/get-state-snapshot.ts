// src/get-state-snapshot.ts
//
// get_state 应答 data（pi RpcSessionState）的生效模型提取规则单一来源。
//
// 两个消费方共用同一实现（禁两份实现漂移）：
//   - control-responses.ts：setModel 热切回读段（switched 结局的生效值判据——不信
//     set_model 应答即真，pi 快照条目是意图回显非生效值）；
//   - get-state-handshake.ts：spawn 握手提取（additive 提 modelProvider/modelId，
//     quota-call-refresh §G2 引擎路径归因的 stamp 播种数据源）。
//
// 形状 = pi Model 对象 `{provider, id, ...}`（pi 快照条目自报，缺任一字段视为状态
// 不完整，由调用方按「回读失败 / 不播种」处置——不虚构生效值）。

/** get_state 应答提取的生效状态子集（字段全部可选 = 不完整状态显式缺席）。 */
export interface PiStateSnapshot { // oe-exempt:20261129:framework:get_state 应答（pi RpcSessionState）的提取契约形状——control-responses 与 get-state-handshake 双消费方共用，接口先立单实现常态
  modelProvider?: string
  modelId?: string
  thinkingLevel?: string
}

/**
 * get_state 应答 data → 生效模型与档位提取（提取规则单一来源）。
 *
 * `data` 来自孙进程 stdout 的 response 帧（不可信外部输出）：非对象 / model 非对象 /
 * 字段非字符串一律视为缺席（容错解析，不抛错）。
 */
export function extractPiStateSnapshot(data: unknown): PiStateSnapshot {
  const out: PiStateSnapshot = {}
  if (data === null || typeof data !== "object") return out
  const d = data as Record<string, unknown>
  const model = d["model"]
  if (model !== null && typeof model === "object") {
    const m = model as Record<string, unknown>
    if (typeof m["provider"] === "string") out.modelProvider = m["provider"]
    if (typeof m["id"] === "string") out.modelId = m["id"]
  }
  if (typeof d["thinkingLevel"] === "string") out.thinkingLevel = d["thinkingLevel"]
  return out
}

/** snapshot → canonical "provider/id" 词形（provider/id 任一缺席 → undefined）。 */
export function modelRefOfSnapshot(snapshot: PiStateSnapshot): string | undefined {
  if (snapshot.modelProvider === undefined || snapshot.modelId === undefined) return undefined
  return `${snapshot.modelProvider}/${snapshot.modelId}`
}
