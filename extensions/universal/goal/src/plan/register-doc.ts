/**
 * plan register-doc（D10）：登记单份产物文档。同 fileName 重登 = version+1 原位覆盖
 * （drawer tab 顺序不跳动）。absPath 由 extension 从 plan 目录推导（不信任 LLM 申报路径）。
 * GUI 宿主：草稿字节快照经 publishPlanDocSnapshot 发布到 artifacts/plan/<slugDir>/<fileName>，
 * 成功才写 state（失败则 state/entry 均不动）；非 GUI / 独立 pi 保持四字段本地登记。
 * 从 tool.ts 抽出以守 max-lines 上限。
 */
import * as fs from "node:fs";
import * as path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PlanDocMeta } from "@zhushanwen/extension-protocol";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";

import { publishPlanDocSnapshot } from "./publish-doc.js";
import { isTaijiGuiHost, persistPlanState, type PlanState } from "./state.js";

export type RegisterDocResult = {
  content: Array<{ type: "text"; text: string }>;
  details:
    | { action: "register-doc"; fileName: string; version: number }
    | { action: "review-error"; reason: "inactive" | "publish-failed" };
};

function registerDocError(reason: "inactive" | "publish-failed", recovery: string): RegisterDocResult {
  return { content: [{ type: "text" as const, text: recovery }], details: { action: "review-error", reason } };
}

/**
 * register-doc（D10 保留独立 action）：登记单份产物文档。同 fileName 重登 =
 * version+1 原位覆盖（drawer tab 顺序不跳动）。absPath 由 extension 从 plan
 * 目录推导（产物写盘位置本身是纪律的一部分，不信任 LLM 申报的路径）。
 * isActive=false 时的检查与 submit-review 同风格——前置条件不满足用 tool result
 * 错误（错误即纠偏指令），不用 throw（throw 留给参数缺失类编程错误）。
 */
export async function executeRegisterDoc(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  params: Record<string, unknown>,
  state: PlanState,
): Promise<RegisterDocResult> {
  if (!state.isActive) {
    return registerDocError(
      "inactive",
      "Plan mode is not active — there is nothing to register. Start a plan with /plan <requirement> first.",
    );
  }

  const fileName = typeof params.fileName === "string" ? params.fileName.trim() : "";
  if (!fileName) {
    throw new Error("fileName is required for register-doc (e.g. plan(action='register-doc', fileName='design.md'))");
  }
  // 路径穿越检查：fileName 必须是 plan 目录内的纯文件名（absPath = join(planDir, fileName)，
  // 放开分隔符/'..' 可把 plan 目录外任意可读文件挂进用户审阅界面——PlanDocsPanel 文档
  // tab 按 absPath 直读渲染）。参数形态错误 throw 带纠正样例（同上方缺参分支风格）。
  if (fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
    throw new Error(
      "fileName must be a plain file name inside the plan directory — path separators and '.'/'..' segments are not allowed (e.g. plan(action='register-doc', fileName='design.md'))",
    );
  }
  const sourceSkill = typeof params.sourceSkill === "string" ? params.sourceSkill.trim() : "";

  const existing = state.docs.find((d) => d.fileName === fileName);
  const version = existing ? existing.version + 1 : 1;
  const absPath = path.join(path.dirname(state.planFilePath), fileName);
  let meta: PlanDocMeta = { fileName, absPath, sourceSkill, version };
  // GUI 宿主：草稿字节快照发布到会话 artifacts 树（artifacts/plan/<slugDir>/<fileName>），
  // 发布成功才写 state（失败则 state/entry 均不动）；非 GUI / 独立 pi 保持四字段本地登记。
  if (isTaijiGuiHost(ctx)) {
    const slugDir = path.basename(path.dirname(state.planFilePath));
    let content: string;
    try {
      content = fs.readFileSync(absPath, "utf8");
    } catch (e) {
      return registerDocError(
        "publish-failed",
        `register-doc 发布失败：读不到草稿文件 ${absPath}（${toErrorMessage(e)}）。恢复动作：先把文档写入 ${absPath} 后重试 register-doc。`,
      );
    }
    const published = await publishPlanDocSnapshot(ctx, { slugDir, fileName, content });
    if (!published.ok) {
      return registerDocError("publish-failed", published.recovery);
    }
    meta = { ...meta, artifactId: published.artifactId };
  }

  if (existing) {
    // 原位置覆盖：drawer 文档 tab 按产出顺序展示，重登记不改变顺序
    state.docs.splice(state.docs.indexOf(existing), 1, meta);
  } else {
    state.docs.push(meta);
  }
  // 无生命周期事件（9 事件表无 register-doc 员）——不写生命周期态，persist 携带
  // state 现值（生命周期写唯一通道 = applyPlanEvent，本 action 无转移）
  persistPlanState(pi, state);

  return {
    content: [{ type: "text" as const, text: `Registered ${fileName} (v${version})` }],
    details: { action: "register-doc", fileName, version },
  };
}

