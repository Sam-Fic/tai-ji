/**
 * 操作裁决派生（deriveOps：把状态 + owner 归属 + 可续裁决折成 { stop, discard, resume, setModel }）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §4.1（状态 × 操作）、§5（操作表）、
 * §6.2（owner 三态与崩溃收编）、§8.2（ops 派生）、§10（操作顺序关键序列）。
 *
 * 为什么 ops 是纯函数派生而不由调用方各判一次：工具 / 命令 / 托盘 / overlay / runtime
 * 投影都要给出「哪些操作可用」，各判一处必出分叉（同一 run 在 UI 显示可 stop、工具却
 * 拒绝）。本模块是唯一裁决处，消费方只按 allowed 渲染 / 转发。
 *
 * 为什么 resume 直接转发传入的 resumability：可续判定单源在 inspectResumability（§6.3，
 * 含需要 IO 的 replay / frontier / model 事实）。在这里重算会迫使本模块也吃那三组事实，
 * 并且两条判定链一旦漂移就会「ops.resume 说可、执行又说不可」。
 *
 * running 的归属判定顺序：owner 活性未知（或缺省）一律全拒（fail-closed，§6.2）；已知
 * alive 时仅本进程持有 actor 才可变更（owner_alive）；已知 dead 由调用方在事务内先收编
 * （run.interrupted{owner_process_exited}），故本模块按可变更放行。ownerIsSelf 只在
 * 活性已知 alive 时参与裁决——活性未知意味着「本进程是否持有 actor」这一事实本身不可信，
 * 不能拿它绕过 fail-closed。
 */

import type {
  OwnerLiveness,
  ResumabilityResult,
  RunOpDecision,
  RunOps,
  RunStatus,
} from "./types.ts";
import type { WorkflowOpErrorCode, WorkflowOpErrorReason } from "../application/errors.ts";

/** deriveOps 的输入（状态 + 归属视角 + 已裁决的可续性）。 */
export interface DeriveOpsInput { // oe-exempt:20261221:framework:B2 跨层契约类型（纯函数裁决输入，单实现常态）
  status: RunStatus;
  /** 仅 running 用；缺省 / undefined 按 unknown fail-closed。 */
  ownerLiveness?: OwnerLiveness;
  /** 判定视角进程是否持有该 run 的 running actor（无 owner 传 false）。 */
  ownerIsSelf: boolean;
  /** resume 裁决直接消费（不重复推导 §6.3 的 2-4 步）。 */
  resumability: ResumabilityResult;
}

/**
 * 每个裁决返回新对象：ops 各字段会被不同消费方读取，共享同一引用时任一处的
 * 就地改写会串改另一项裁决（也便于测试断言各字段相互独立）。
 */
function allow(): RunOpDecision {
  return { allowed: true };
}

function deny(code: WorkflowOpErrorCode, reason?: WorkflowOpErrorReason): RunOpDecision {
  return reason === undefined ? { allowed: false, code } : { allowed: false, code, reason };
}

/** 把 inspectResumability 的结果原样转成 resume 裁决（不重新推导、不换码）。 */
function resumeDecision(resumability: ResumabilityResult): RunOpDecision {
  if (resumability.resumable) {
    return allow();
  }
  return deny(resumability.code, resumability.reason);
}

/** 派生变更操作裁决集（终态全拒 / interrupted / running × owner 三态，见 §4.1）。 */
export function deriveOps(input: DeriveOpsInput): RunOps {
  switch (input.status) {
    case "completed":
    case "failed":
    case "cancelled":
      // 终态吸收（I4）：无任何出边。
      return {
        stop: deny("already_terminal"),
        discard: deny("already_terminal"),
        resume: deny("already_terminal"),
        setModel: deny("already_terminal"),
      };

    case "interrupted":
      // 已停未结算：stop 无意义（not_interrupted）；discard / setModel 合法；
      // resume 由可续判定裁决（回放依据 / frontier / 模型）。
      return {
        stop: deny("not_interrupted"),
        discard: allow(),
        resume: resumeDecision(input.resumability),
        setModel: allow(),
      };

    case "running": {
      const liveness: OwnerLiveness = input.ownerLiveness ?? "unknown";
      if (liveness === "unknown") {
        // 无法证明 owner 已死 → fail-closed，四项全拒（ownerIsSelf 不参与：活性未知时
        // 该事实不可信，不能用来绕过）。
        const blocked = (): RunOpDecision => deny("run_already_running", "owner_unknown");
        return { stop: blocked(), discard: blocked(), resume: blocked(), setModel: blocked() };
      }
      if (liveness === "alive") {
        // 活 owner：本进程（ownerIsSelf）可 stop / discard / setModel；非本进程一律
        // run_already_running(owner_alive)。resume 恒拒（运行中不可 resume，ownerIsSelf
        // 也一样——活着的 actor 正在跑，续跑无意义）。
        const own = (): RunOpDecision => allow();
        const foreign = (): RunOpDecision => deny("run_already_running", "owner_alive");
        return {
          stop: input.ownerIsSelf ? own() : foreign(),
          discard: input.ownerIsSelf ? own() : foreign(),
          resume: deny("run_already_running", "owner_alive"),
          setModel: input.ownerIsSelf ? own() : foreign(),
        };
      }
      // dead：调用方事务内先收编为 interrupted 再执行原操作（stop 收编即完成）；
      // 四项均可变更，resume 仍按可续判定（通常可续，但回放依据 / frontier / 模型
      // 任一不过仍应拒）。
      return {
        stop: allow(),
        discard: allow(),
        resume: resumeDecision(input.resumability),
        setModel: allow(),
      };
    }
  }
}
