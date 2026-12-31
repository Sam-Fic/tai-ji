import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerDeferredMethod } from "@zhushanwen/extension-protocol/host-bridge";

import { registerPlanCommand, runPlanAbort } from "./command.js";
import {
  PLAN_CONTEXT_CUSTOM_TYPE,
  PLAN_MODE_TOOLS,
  createPlanCtx,
  lastRawPlanState,
  isTaijiGuiHost,
  persistPlanState,
  reconstructPlanState,
  snapshotActiveTools,
} from "./state.js";
import { registerPlanTool } from "./tool.js";
import { updatePlanWidget } from "./widget.js";

export interface PlanExtensionDeps {
  /** no-ask 激活谓词（同包直读 GoalSession 状态；缺省 false = fail-open） */
  isNoAskActive?: () => boolean;
  /** 包内 goal 桥（execute 档 complete 直调 goal createGoal） */
  goalBridge?: import("../bridge.js").GoalBridge;
}

export default function planExtension(pi: ExtensionAPI, deps?: PlanExtensionDeps) {
  // 单 ctx 对象（D-B4-3）：states（per-session 生命周期态缓存）+ controllers（挂起
  // select 注册表——E10：submit-review 审批 + complete 执行方式选择两处共用；值 =
  // PendingSelect 含解散来源槽位，D-B1-2；发挂起 select 前 fresh，settled/重建/关闭
  // 即弃）两表收敛 + dissolveAll 解散方法（exitPlanMode 入口经它打 'self' 标）
  const planCtx = createPlanCtx(deps);

  // Host Bridge `plan.abort` 延迟方法的 ctx 源：延迟 handler 无 ctx 入参，读最近一次
  // session_start 的 ctx（同 base-tools / smart-context / provider 先例——session 替换
  // 即覆盖，无 stale 累积）；首个 session_start 前为 undefined，handler 以
  // method_unavailable 明确失败（不静默吞）。
  let latestAbortCtx: ExtensionContext | undefined;

  registerPlanTool(pi, planCtx);
  registerPlanCommand(pi, planCtx);

  // Host Bridge `plan.abort` 方法提供者（延迟登记）：与 /plan abort 命令同一执行体
  //（runPlanAbort——exit 链单入口 + ExitResult notify 映射，禁止第二套逻辑），
  // host-bridge 扩展在通道 READY 后经 installDeferredMethods 消费本登记（mount 早于
  // bootstrap 也不丢）。params = {}（无参数；桥接通道无命令 args 环节）。handler 无
  // ctx 入参，读最近一次 session_start 的 ctx（latestAbortCtx）；首个 session_start
  // 前到达 = method_unavailable 明确失败（不静默吞，runtime 侧作为明确失败上抛）。
  // 退出结果（ExitResult）经 ctx.ui.notify 照命令路投递，用户可见性与命令通道一致。
  registerDeferredMethod("goal", "plan.abort", () => {
    const ctx = latestAbortCtx;
    if (ctx === undefined) {
      throw Object.assign(
        new Error("plan.abort: no session context yet (session_start has not fired)"),
        { code: "method_unavailable" },
      );
    }
    runPlanAbort(pi, planCtx, ctx);
    return { aborted: true };
  });

  // Reconstruct state on session start
  pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
    // Host Bridge plan.abort 延迟方法的 ctx 源（见 latestAbortCtx 注释）
    latestAbortCtx = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    const state = reconstructPlanState(ctx);
    planCtx.states.set(sessionId, state);
    // session 重建即弃旧 controller：挂起 select 只存在于 tool execute 进行中的
    // turn，pi 重生后不可能有存活的 select；残留的已 abort controller 禁止复用
    // （发起新挂起 select 会 fresh 新建，此处删除是防御性清理）
    planCtx.controllers.delete(sessionId);
    updatePlanWidget(ctx, state);
    // If plan mode was active, re-restrict tools to the plan-mode set (includes bash — file-write constraints come from the injected plan mode prompt)
    if (state.isActive) {
      // 补收拢前先记快照（快照式恢复语义，state.ts snapshotActiveTools）：pi 重生后
      // 激活集即默认集——本进程内「进入 plan 前」状态的最好近似，退出时按它还原
      snapshotActiveTools(pi, planCtx, sessionId);
      pi.setActiveTools(PLAN_MODE_TOOLS);

      // E3 按 state 查表恢复（D5/D9④）：挂起交互点（审批 select / 执行方式 form）随 pi
      // 进程消亡。本 hook 跑在 pi 懒重生之后（taiji 冷启动不拉 pi 进程——用户重开 session
      // 发首条消息时 pi 才重生、hook 才跑），此时冷启动扫描已恢复持久态但挂起交互不复存在
      //（上方 delete 已清残留 controller，pi 重生后不可能有存活的挂起）→ 按 state 查表
      // steer 恢复（恢复动作全部在 extension 侧，前端不造失败信号链；旧 entry 无 state 字段
      // 经 reconstructPlanState 的 reviewState 映射后同样落本表，D2 读方①）：
      // - reviewing：按宿主分流（F-W3-1，见分支内注释）；
      // - revising：继续按评论修订并重新提交（P1-1：原实现只覆盖 awaiting，revising
      //   崩溃后审批条恒显假「修订中」且无任何恢复指引）；
      // - dispatching（D5 E3 新支，覆盖现状自认的不可恢复窗口）：崩溃消散的表单即
      //   「无选择解散」极端形态——先走 review_aborted 边落 approved（批准事实保留，
      //   且使重调 complete 的 approve 边合法），再 steer 重调 complete 重新选执行方式。
      //   其余态（planning/approved/终态）不打扰（S16「重开 session 无 E3 重挂打扰」）。
      if (state.state === "reviewing") {
        // F-W3-1 审批条复活拦截（S8①/S2「stop 后不复活」+ D8/S6 恢复语义）：taiji GUI
        // 宿主下 E3 **不自动 steer 重挂**——steer triggerTurn 是无人值守自动重提通道
        // （pi 进程重启 → agent 自动 submit-review → 新 select 挂起 → 审批条复活，
        // 用户停止/搁置的审批在无任何用户输入介入时自己回来）。宿主形态只落
        // resumeHint='resubmit'：renderer degraded 分支（state=reviewing ∧ 无挂起，
        // PlanReviewBar）据此呈现「审批提问已随会话重启失效 + 重新提交审批」按钮，
        // 用户点击（= 用户输入介入）才重提——agent 侧 submit-review 对 reviewing 降级
        // 态的自环重挂照常放行，恢复触发权归用户。独立 pi（TUI）没有 degraded 按钮，
        // 自动重挂是唯一恢复路径（F8 死路防护），steer 保留。
        // 分流判定与 executeSubmitReview 的 E8 宿主分流同源（isTaijiGuiHost，D-B1-7）。
        if (!isTaijiGuiHost(ctx)) {
          // D9④：E3 重挂是唯一「不重新思考」场景——steer 原样回传上轮 selfReview 全文，
          // 豁免只发生在「自审内容」（复用既有结论），不存在绕过「过门义务」的路径
          const carried =
            state.selfReview ?? "(none recorded — write a brief self-review before re-submitting)";
          pi.sendMessage(
            {
              customType: PLAN_CONTEXT_CUSTOM_TYPE,
              content:
                "[PLAN MODE] A previous review request was interrupted (session restarted). " +
                "The registered documents are still waiting for user approval. " +
                "The self-review for this exact document set is already done — carry it back VERBATIM as the selfReview parameter, no need to redo the thinking:\n\n" +
                `<self-review>\n${carried}\n</self-review>\n\n` +
                "Call plan(action='submit-review', selfReview='<the text above>') now to re-hang the review dialog.",
              display: false,
            },
            { deliverAs: "steer", triggerTurn: true },
          );
        }
        // E3 重挂即落 'resubmit' resumeHint + persist（此处原只发 steer 不落盘，renderer
        // 冷启动扫描的 View 恒无 hint、恒渲染通用文案；落盘后才能渲染「会话已重启，
        // 尚未重新提交」分支）。无条件覆盖既有 hint 为有意——「会话已重启」语义
        // 优先成立（P3-9 登记）；清除 = submit-review 重挂起点（clearRoundFields 单函数
        // 出口，D4）。宿主形态该 hint 即 degraded 分源文案的判定源（无 steer，按钮文案依赖它）。
        state.resumeHint = "resubmit";
        persistPlanState(pi, state);
      } else if (lastRawPlanState(ctx) === "revising") {
        // 修订续接恢复先把磁盘事实迁移落盘一次（wire revising → planning 收窄值，
        // applyPlanStateEntry 领域边界收窄），再 steer 续接修订——落盘后同 entry 重建
        // 不再命中旧值分支（与 dispatching 分支同口径：恢复只消费一次，S16 无重复
        // 打扰——agent 续接后若只回文本未调工具，也不会每次 session_start 重复 steer）。
        // 判定源 = 最后一条 plan-state entry 的原始 wire 值（一次性现扫，不在 PlanState
        // 上挂内存影子字段——领域收窄不外溢 wire 事实）。
        persistPlanState(pi, state);
        pi.sendMessage(
          {
            customType: PLAN_CONTEXT_CUSTOM_TYPE,
            content:
              "[PLAN MODE] A revision round was interrupted (session restarted). The user's revision comments were already injected — continue handling them: rewrite the documents, re-register each revised document via plan(action='register-doc'), then re-submit via plan(action='submit-review', selfReview='<a fresh self-review for the revised documents>').",
            display: false,
          },
          { deliverAs: "steer", triggerTurn: true },
        );
      } else if (lastRawPlanState(ctx) === "dispatching") {
        // 表单挂起恢复（旧 dispatching 分支，MF-2 修后口径）：先把磁盘事实迁移到领域态
        // approved（收窄落盘一次），再 steer 恢复执行方式选择——磁盘值从 dispatching 变
        // approved 后，后续 session_start 不再命中本分支（恢复只消费一次，S16 无重复打扰）。
        persistPlanState(pi, state);
        pi.sendMessage(
          {
            customType: PLAN_CONTEXT_CUSTOM_TYPE,
            content:
              "[PLAN MODE] The plan was approved and the execution-method choice was interrupted (session restarted). " +
              "The approval stands. Re-initiate the execution-method choice by calling plan(action='complete') now. " +
              "Do not implement any changes before the user picks an execution method.",
            display: false,
          },
          { deliverAs: "steer", triggerTurn: true },
        );
      }
    }
  });

  // U6b：树回退（撤回 __taiji_nav__ → navigateTree / 用户树跳转）后即时重建 plan
  // 内存态，消除 getPlanState 缓存命中短路的 stale 窗口（运行中撤回后压缩摘要会按
  // 陈旧 state 注入被撤 requirement）。
  //
  // 纯重建体（todo 的 session_tree handler 同款）——只做 reconstruct + 缓存同步 +
  // widget 刷新。为什么绝不复刻 session_start 块的副作用（E3 steer 重挂 /
  // setActiveTools / persistPlanState）：本事件由撤回编排触发，steer 会让撤回编排
  // 自己注入消息（违背「被撤内容从未发生」语义），persist 会向回退后的新分支追加
  // entry 污染文件尾。缓存同步（planCtx.states.set）保持「getPlanState 缓存命中 = 最新
  // 重建态」——session_start 块的重建走同一 reconstructPlanState（已含活跃路径裁剪）。
  pi.on("session_tree", async (_event: unknown, ctx: ExtensionContext) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const state = reconstructPlanState(ctx);
    planCtx.states.set(sessionId, state);
    updatePlanWidget(ctx, state);
  });


  // Clean up on session end
  pi.on("session_shutdown", async (_event: unknown, ctx: ExtensionContext) => {
    const sessionId = ctx.sessionManager.getSessionId();
    planCtx.states.delete(sessionId);
    planCtx.controllers.delete(sessionId);
    planCtx.toolSnapshots.delete(sessionId);
  });
}
