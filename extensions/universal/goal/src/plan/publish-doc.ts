/**
 * plan 文档发布快照（register-doc GUI 路径）：草稿字节经 ARTIFACT_MARKER publish 发布到
 * 会话 artifacts 树（artifacts/plan/<slugDir>/<fileName>），成功回 artifactId。
 * 从 tool.ts 抽出以守 max-lines 上限；纯编排、零状态。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { callArtifactMarker, type GuiContext } from "@zhushanwen/extension-protocol";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";

/** artifact marker 客户端所需 GuiContext 最小子集（与 canvas / artifact 工具同形）。 */
function toArtifactGuiCtx(ctx: ExtensionContext): GuiContext {
  return {
    mode: ctx.mode,
    hasUI: ctx.hasUI,
    ui: { select: ctx.ui.select as NonNullable<GuiContext["ui"]>["select"] },
  };
}

/** publish 应答中的 artifactId（结构守卫：不信任外部格式）。 */
function publishedArtifactIdOf(reply: unknown): string | undefined {
  if (typeof reply !== "object" || reply === null || Array.isArray(reply)) return undefined;
  const ref = (reply as Record<string, unknown>).ref;
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) return undefined;
  const id = (ref as Record<string, unknown>).artifactId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

export type PublishPlanDocResult =
  | { ok: true; artifactId: string }
  | { ok: false; recovery: string };

/** 发布 plan 文档快照（确定性 entry：重登同路径 artifactId 不变、revision 随内容变）。 */
export async function publishPlanDocSnapshot(
  ctx: ExtensionContext,
  input: { slugDir: string; fileName: string; content: string },
): Promise<PublishPlanDocResult> {
  let reply: unknown;
  try {
    reply = await callArtifactMarker(toArtifactGuiCtx(ctx), {
      action: "publish",
      params: {
        namespace: "plan",
        subDir: input.slugDir,
        fileName: input.fileName,
        content: input.content,
        kind: "markdown",
        format: "markdown",
        supportingFiles: [],
      },
    });
  } catch (e) {
    return {
      ok: false,
      recovery: `register-doc 发布失败：${toErrorMessage(e)}。恢复动作：核对 runtime 与扩展版本一致、会话 artifacts 目录可写后重试 register-doc。`,
    };
  }
  const artifactId = publishedArtifactIdOf(reply);
  if (artifactId === undefined) {
    return {
      ok: false,
      recovery: "register-doc 发布应答缺 artifactId（协议漂移）。恢复动作：核对 runtime 与扩展版本一致后重试 register-doc。",
    };
  }
  return { ok: true, artifactId };
}
