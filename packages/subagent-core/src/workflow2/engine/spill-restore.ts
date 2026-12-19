/**
 * spill 结果还原族（engine 模块级 helper 拆分；读侧单源 = readSpillResult sha256 校验）。
 *
 * 从 engine.ts 拆出（结构约束）：补投/续跑侧的结果还原与 spillRef 收集，只依赖
 * domain 类型与 storage 读取，无引擎运行时状态（RunRuntime 留在 engine.ts）。
 */
import type { StepOutcomeEnvelope, WorkflowRunEvent } from "../domain/types.ts";
import { readSpillResult } from "../storage/journal-store.ts";

/** 已落定步骤的回放信封（内联结果优先；spillRef 走文件还原；均缺 → 显式原因）。 */
export function restoreSettledEnvelope(
  step: { result?: StepOutcomeEnvelope; spillRef?: string; spillSha256?: string; durationMs?: number; memberSubagentId?: string; sessionFile?: string; toolCallCount?: number },
  artifactsDir: string,
): SpillEnvelopeRestore {
  if (step.result !== undefined) return { envelope: step.result };
  if (step.spillRef !== undefined) return restoreSpilledEnvelope(step.spillRef, step.spillSha256, step, artifactsDir);
  return { reason: "inline result missing (no result and no spillRef in the settled event)" };
}

/** 补投时结果载荷不可还原的显式披露（不伪造裸 outcome 首行；保持防偷懒语义）。 */
export const RESULT_UNAVAILABLE_NOTE =
	"Note: the script result payload could not be reloaded from its spill artifact — the business outcome tag is unverifiable; read the journal before reporting this run as a success.";

/** journal 内全部 spillRef（步骤落定 + 终局结果；续跑 part 派生输入）。 */
export function spillRefsOf(events: readonly WorkflowRunEvent[]): string[] {
  const refs: string[] = [];
  for (const event of events) {
    if (event.type !== "step.settled" && event.type !== "run.settled") continue;
    if (event.spillRef !== undefined) refs.push(event.spillRef);
  }
  return refs;
}

/** 从 spill 文件还原终局结果（补投与首发同源；读失败 → unavailable + 原因）。 */
export function restoreSpilledResult(spillRef: string | undefined, expectedSha256: string | undefined, artifactsDir: string): { result?: unknown; unavailable: boolean; reason?: string } {
  if (spillRef === undefined) return { unavailable: false };
  try {
    return { result: readSpillResult(spillRef, artifactsDir, expectedSha256).value, unavailable: false };
  } catch (err) {
    return { unavailable: true, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** spill 信封还原结果（失败必带原因：resume 的 replay_unavailable 回执要能指向哪个文件、哪类故障）。 */
type SpillEnvelopeRestore = { envelope: StepOutcomeEnvelope } | { reason: string };

/**
 * 从 spill 文件重建回放信封（保真回放）。
 *
 * 读依据走 `readSpillResult`（常规文件前置 + sha256 校验）：裸 readFileSync 在 FIFO 上
 * 永久阻塞（无写端），且会把被改写的内容当成历史结果回放给脚本（I6 只盖输入哈希，
 * 不盖结果依据）。任一故障 → 返回原因，调用方必须 fail-fast 拒续跑。
 */
function restoreSpilledEnvelope(
  spillRef: string,
  expectedSha256: string | undefined,
  step: { durationMs?: number; memberSubagentId?: string; sessionFile?: string; toolCallCount?: number },
  artifactsDir: string,
): SpillEnvelopeRestore {
  try {
    const { value } = readSpillResult(spillRef, artifactsDir, expectedSha256);
    return {
      envelope: {
        ok: true,
        value,
        rawText: "",
        ...(step.memberSubagentId !== undefined ? { memberSubagentId: step.memberSubagentId } : {}),
        ...(step.sessionFile !== undefined ? { sessionFile: step.sessionFile } : {}),
        ...(step.toolCallCount !== undefined ? { toolCallCount: step.toolCallCount } : {}),
        durationMs: step.durationMs ?? 0,
      },
    };
  } catch (err) {
    return { reason: `spill ${spillRef} — ${err instanceof Error ? err.message : String(err)}` };
  }
}
