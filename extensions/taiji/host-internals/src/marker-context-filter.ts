/**
 * LLM 上下文的投递标记过滤：`<!--taiji:msg:<uuid>-->` 随文本落盘是跨 pi 边界唯一身份
 * 载体，会话文件里谁都不剥；仅 LLM 视野在此剥掉——模型看不到标记即不会回显/续写用户
 * 手打的伪造标记（message-domain-lifecycle §5）。无状态纯函数，不写 entry 不排队。
 *
 * 常量 = [窄镜像 shared message-identity（MESSAGE_MARKER_PREFIX/SUFFIX + stripMarkers
 * 语义），登记 check-cross-process-literals]：本包独立发布不依赖 @taiji/shared。标记体
 * 宽松 [^>]*：新单形态裸 uuid、legacy `u-` 前缀、旧 `m-` 收养与残缺历史形态都剥（用户
 * 文本任意字符串，识别面必须超集于产生面）；只剥紧邻的单个前导分隔符（空格或换行）。
 */

import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

// 窄镜像 shared message-identity 的标记字面量前后缀（登记 check-cross-process-literals）
const MESSAGE_MARKER_PREFIX = "<!--taiji:msg:";
const MESSAGE_MARKER_SUFFIX = "-->";

// 窄镜像 shared stripMarkers：可选单个前导分隔符 + 宽松标记体，全局剥全部出现
const MARKER_STRIP_RE = new RegExp(`[ \\n]?${MESSAGE_MARKER_PREFIX}[^>]*${MESSAGE_MARKER_SUFFIX}`, "g");

/**
 * context 钩子：LLM 调用前剥投递标记；无标记不产出新数组（零成本直通）。
 * 覆盖面 = 一切进 LLM 视野的文本面：user/assistant/custom 的 content（string 或 text
 * blocks）+ compactionSummary/branchSummary 的 summary 字段——pi 压缩链（compact()
 * completeSimple 直连）不经本钩子，摘要若回显标记，随后的常规请求经本钩子剥除，
 * 模型视野不携带（压缩请求自身一次性的暴露为已知边界，见 prune G3-P1 处置）。
 */
export function registerMarkerContextFilter(pi: ExtensionAPI): void {
  pi.on("context", (event: ContextEvent) => {
    let changed = false;
    const messages = event.messages.map((message) => {
      if ("summary" in message && typeof (message as { summary?: unknown }).summary === "string") {
        const stripped = (message as { summary: string }).summary.replace(MARKER_STRIP_RE, "");
        if (stripped === (message as { summary: string }).summary) return message;
        changed = true;
        return { ...message, summary: stripped } as typeof message;
      }
      const { content } = message as { content?: unknown };
      if (content === undefined) return message;
      if (typeof content === "string") {
        const stripped = content.replace(MARKER_STRIP_RE, "");
        if (stripped === content) return message;
        changed = true;
        return { ...message, content: stripped } as typeof message;
      }
      if (!Array.isArray(content)) return message;
      let blockChanged = false;
      const blocks = content.map((block) => {
        if (block.type !== "text") return block;
        const stripped = block.text.replace(MARKER_STRIP_RE, "");
        if (stripped === block.text) return block;
        blockChanged = true;
        return { ...block, text: stripped };
      });
      if (!blockChanged) return message;
      changed = true;
      return { ...message, content: blocks } as typeof message;
    });
    return changed ? { messages } : undefined;
  });
}
