// src/interface/gui/bg-notify-render.ts
//
// background 完成通知的对话流渲染器。
// pi.registerMessageRenderer("subagent-bg-notify", ...) 注册。
//
// notifier.ts 设 display:true + triggerTurn:true：
//   - display:true → Pi 创建 CustomMessageComponent（customMessageBg 背景色块，
//     与 tool block 的 toolSuccessBg 视觉区分），调本 renderer 渲染内容
//   - triggerTurn:true → 唤醒父 agent 下一 turn，让 LLM 看到「X 完成」
//
// 渲染内容（紧凑单行/双行，紫色背景 + 圆角边框）：
//   ╭──────────────────────────────────────────────────╮
//   │ ✓ agent · model — background subagent finished   │
//   │   {结果首行 / Error 首行}                          │
//   ╰──────────────────────────────────────────────────╯
//
// 注意：renderer 自己施加紫色背景（customMessageBg）。Pi 的
// CustomMessageComponent 对 customRenderer 返回的组件是「裸 addChild」——
// 只有 renderer 返回 undefined（走 default 渲染）时才套 customMessageBg box。
// 故返回裸 Text 会丢失紫色背景，必须显式 Box 包裹。

import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

import { displayAgentName } from "@zhushanwen/subagent-core";
import { deriveSettlementOutcome } from "@zhushanwen/subagent-core";
import { CLOSED_REASONS } from "@zhushanwen/subagent-core";
import type { SubagentClosedReason } from "@zhushanwen/subagent-core";
import {
  firstLineSanitized,
  shortId,
  statusGlyph,
  type ThemeLike,
} from "../format/format.ts";
import { padToVisible, truncLine } from "../tui/tui-kit.ts";

/** agent 名最大显示宽度。 */
const AGENT_MAX_WIDTH = 40;
/** 完成块正文最大显示宽度。 */
const BODY_MAX_WIDTH = 80;
/** model 名最大显示宽度（避免 provider/model 路径过长撑爆 head 行）。 */
const MODEL_MAX_WIDTH = 30;
/** 边框内左右 padding（│ 后、│ 前各 1 空格）。 */
const INNER_PAD = 1;
/** 边框左右 padding 总宽（两侧 INNER_PAD）。 */
const INNER_PAD_TOTAL = 2;
/** 边框左右字符占用的列数（│ 和 │ 各 1 列）。 */
const BORDER_CHARS = 2;
/** 能画出完整边框的最小宽度（│ │ 各 1 + 至少 1 内容列）。 */
const MIN_BORDER_WIDTH = BORDER_CHARS + INNER_PAD_TOTAL + 1;

/**
 * record 域轮终 outcome 子集（[W2 D5] 单源 WorkflowSettlementOutcome 收窄别名——interrupted 只由
 * run 收编/回收路径写入，record 轮终构造性不可达）。本文件原经 core 的
 * SubagentOutcome 消费同值联合；[D2]（workflow-run-resume-revision）WorkflowSettlementOutcome
 * 词表重构后 Exclude 派生失效（interrupted 已移出），本域改独立实体字面量、与
 * core execution/assembly/types.ts 的 SubagentOutcome 三值同构（record 域终局
 * 形态不含 run 级 time_limited）。
 */
type RecordOutcome = "completed" | "failed" | "cancelled";

/**
 * background 完成通知的 record 形态（从 message.details 提取）。
 * notifier.ts 构造，本文件防御性解析。
 */
interface BgNotifyRecord {
  id: string;
  /** v4 B-1: closed（终态，含 cancelled）或 running（对话模式轮次完成，旧 idle）。 */
  status: "running" | "closed";
  /** L2 关闭原因子枚举（内部诊断 + outcome 兜底派生输入；经 toClosedReason 防御性收窄）。 */
  closedReason?: SubagentClosedReason;
  /** 终态三态对外语义（U3 C-outcome）。缺失（升级前旧消息重放）时按 deriveSettlementOutcome 兜底。 */
  outcome?: RecordOutcome;
  agent: string;
  model?: string;
  result?: string;
  error?: string;
  /** [MF#1] worktree background 完成通知携带的 patch 文件路径。 */
  patchFile?: string;
}

/**
 * 渲染 background 完成通知。
 *
 * 契约（Pi MessageRenderer，core/extensions/types.ts:1060）：
 *   (message: CustomMessage, options: { expanded }, theme: Theme) => Component | undefined
 *
 *   display:true 时 Pi 调本方法，返回 BorderedBgBox（紫色背景 + 圆角边框）。
 *   details 异常 → 返回 undefined 走 Pi 默认渲染（兜底）。
 *
 *   details 形态（单条）：BgNotifyRecord（status/agent/id/result/error）。
 *   [collect 退役] 批量形态的生产方（sync 批通知 notifyBatch）已删除，但 ledger 合并
 *   投递（同边沿多条 pending 合批）仍会产 { batch: true, items } 批载荷——details
 *   非单条形态走 Pi 默认渲染兜底（数据不丢，TUI 外观降级）。
 */
export function renderBgNotifyMessage(
  message: { details?: unknown },
  _options: { expanded: boolean },
  theme: Theme,
): Component | undefined {
  const t = theme as ThemeLike;

  const record = extractBgNotifyRecord(message.details);
  if (!record) return undefined;
  return new BorderedBgBox(renderRecordLines(record, t), t);
}

// ============================================================
// 边框 + 背景组件
// ============================================================

/**
 * 紫色背景（customMessageBg）+ 圆角边框（customMessageLabel 色）的自定义组件。
 *
 * 为何不用 Box 组件：Box 只做 padding + 背景，不画 Unicode 边框字符。
 * 本组件在 render(width) 时动态画 `╭─╮ │ ╰─╯` 边框，内部行施加紫色背景。
 *
 * ANSI 安全：内容行可能含 `\x1b[0m`（来自 truncLine 截断或 chalk），
 * 它是全局重置会清除背景色（背景框内省略号后失去背景的根因）。
 * 本组件在施加背景前，把行内全局 reset 替换为只重置前景/粗体/斜体/下划线
 * 的精确 reset（不含背景 `\x1b[49m`），确保背景不断裂。
 *
 * 导出面：组交付通知渲染器（group-notify-render.ts）同族复用同一背景框。
 */
export class BorderedBgBox implements Component {
  private lines: string[];
  private t: ThemeLike;
  private cache: { width: number; lines: string[] } | undefined;

  constructor(lines: string[], t: ThemeLike) {
    this.lines = lines;
    this.t = t;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): string[] {
    if (this.cache && this.cache.width === width) return this.cache.lines;

    const t = this.t;
    const borderColor = "customMessageLabel";

    // 窄宽度退化：放不下边框时，去掉边框只保留背景内容（不撑破对齐）
    if (width < MIN_BORDER_WIDTH) {
      const innerWidth = Math.max(1, width);
      const result: string[] = [];
      for (const line of this.lines) {
        const truncated = truncLine(line, innerWidth);
        const bgSafe = sanitizeAnsiForBg(truncated);
        const padded = padToVisible(bgSafe, innerWidth);
        result.push(t.bg("customMessageBg", padded));
      }
      this.cache = { width, lines: result };
      return result;
    }

    // 正常宽度：画完整边框
    // 边框占 BORDER_CHARS 列（左右各 1 个 │），内部 padding 各 INNER_PAD 空格
    const innerWidth = width - BORDER_CHARS - INNER_PAD_TOTAL;
    const horizLen = width - BORDER_CHARS;

    const result: string[] = [];

    // 顶边框：╭─...─╮
    result.push(
      t.fg(borderColor, "╭" + "─".repeat(horizLen) + "╮"),
    );

    // 内容行：│ {bg(内容)} │
    for (const line of this.lines) {
      const truncated = truncLine(line, innerWidth);
      const bgSafe = sanitizeAnsiForBg(truncated);
      const padded = padToVisible(bgSafe, innerWidth);
      const content = t.bg("customMessageBg", " ".repeat(INNER_PAD) + padded + " ".repeat(INNER_PAD));
      result.push(t.fg(borderColor, "│") + content + t.fg(borderColor, "│"));
    }

    // 底边框：╰─...─╯
    result.push(
      t.fg(borderColor, "╰" + "─".repeat(horizLen) + "╯"),
    );

    this.cache = { width, lines: result };
    return result;
  }
}

/**
 * 把行内的全局 ANSI reset 替换为不破坏背景色的精确 reset。
 *
 * `\x1b[0m`（含 `\x1b[0;Nm` 组合形式、`\x1b[m` 省略形式）会清除背景色
 * （`\x1b[49m` 语义），在紫色背景框内导致省略号后失去背景。
 *
 * 替换为 `\x1b[39m\x1b[22m\x1b[23m\x1b[24m`——分别重置前景色、粗体、斜体、
 * 下划线。这覆盖了内容行可能用到的所有前景 SGR 类别，且不含背景 reset。
 */
function sanitizeAnsiForBg(text: string): string {
  // 匹配全局 reset：\x1b[0m / \x1b[m / \x1b[0;Nm / \x1b[0;N;Mm 等以 0 开头的 SGR
  return text.replace(/\x1b\[0*(?:;[\d;]*)*m/g, "\x1b[39m\x1b[22m\x1b[23m\x1b[24m");
}

// ============================================================
// 内容行生成
// ============================================================

/**
 * 渲染单条 record 为多行文本（纯视觉文本，不含边框/背景——由 BorderedBgBox 包裹）。
 *
 * 格式（两行）：
 *   第 1 行（标题）：✓/✗/■ glyph + agent + model + 状态描述 + shortId
 *     - done:      `✓ default — background subagent finished - bg-f6f731-10`
 *     - failed:    `✗ default — background subagent failed - bg-f6f731-10`
 *     - cancelled: `■ default — background subagent cancelled - bg-f6f731-10`
 *   第 2 行（正文）：结果首行 / Error 首行 / cancelled 无第二行
 */
/**
 * 标题行组装（renderRecordLines 拆出）：glyph 与 verb 只读 outcome 分流 + model 段
 * （空则省略，向后兼容旧 record）。
 *
 * [§2.2 通知字形修复] 字形与 verb 同源、只读 outcome：终态 record 的 status 恒为
 * "closed"（statusGlyph 对 closed 返回 ✓ success），此前失败通知会画绿勾 + "failed"
 * 文案自相矛盾。running 记录（无 outcome）仍走 statusGlyph。
 */
function recordHeadLine(record: BgNotifyRecord, outcome: RecordOutcome, t: ThemeLike): string {
  const glyph =
    outcome === "failed"
      ? { icon: "✗", color: "error" as const }
      : outcome === "cancelled"
        ? { icon: "■", color: "muted" as const }
        : statusGlyph(record.status);
  const icon = glyph.icon ?? "•";
  const agent = truncLine(displayAgentName(record.agent), AGENT_MAX_WIDTH);
  // model 段：agent 后、状态描述前，accent 色。空则省略（向后兼容旧 record）。
  const modelPart = record.model
    ? ` ${t.fg("dim", "·")} ${t.fg("accent", truncLine(record.model, MODEL_MAX_WIDTH))}`
    : "";
  const verb = outcome === "cancelled" ? "cancelled" : outcome === "failed" ? "failed" : "finished";
  const idShort = shortId(record.id);
  return `${t.fg(glyph.color, icon)} ${t.bold(agent)}${modelPart}${t.fg("dim", ` — background subagent ${verb} - ${idShort}`)}`;
}

/**
 * closed 态正文行组装（renderRecordLines 拆出）：cancelled 无正文（空数组）；
 * failed 显示 Error 首行；其余结果首行 / patch 提示（[MF#1]）。空数组由调用方
 * 与 head 拼接（单行 = 仅标题）。
 */
function closedBodyLines(record: BgNotifyRecord, outcome: RecordOutcome, t: ThemeLike): string[] {
  if (outcome === "cancelled") return [];
  if (outcome === "failed") {
    return [t.fg("dim", truncLine(`Error: ${firstLineSanitized(record.error ?? "")}`, BODY_MAX_WIDTH))];
  }
  if (!record.result && !record.patchFile) return [];
  const lines: string[] = [];
  if (record.result) {
    lines.push(t.fg("dim", truncLine(firstLineSanitized(record.result), BODY_MAX_WIDTH)));
  }
  // [MF#1] 显示 patch 路径提示（与 LLM content 同源），让用户也能看到改动需 `git apply`。
  if (record.patchFile) {
    lines.push(t.fg("dim", truncLine(`patch: ${record.patchFile} (run: git apply)`, BODY_MAX_WIDTH)));
  }
  return lines;
}

/**
 * 渲染单条 record 为多行文本（纯视觉文本，不含边框/背景——由 BorderedBgBox 包裹）。
 *
 * 格式（两行）：
 *   第 1 行（标题）：✓/✗/■ glyph + agent + model + 状态描述 + shortId
 *     - done:      `✓ default — background subagent finished - bg-f6f731-10`
 *     - failed:    `✗ default — background subagent failed - bg-f6f731-10`
 *     - cancelled: `■ default — background subagent cancelled - bg-f6f731-10`
 *   第 2 行（正文）：结果首行 / Error 首行 / cancelled 无第二行
 * （组装拆见 recordHeadLine / closedBodyLines。）
 */
function renderRecordLines(record: BgNotifyRecord, t: ThemeLike): string[] {
  // U3 C-outcome：verb 与正文分流只读 outcome——单一权威派生（升级前旧消息重放等
  // details 缺 outcome 的存量形态经 deriveSettlementOutcome(closedReason, error) 兜底，非同构
  // 重写）。判定先于 patchFile：failed 分支不展示 patch/result（失败轮也会写
  // patchFile，历史 bug 存档见 deriveSettlementOutcome 注释）。
  const outcome = record.outcome ?? deriveSettlementOutcome(record.closedReason, record.error);
  const head = recordHeadLine(record, outcome, t);
  switch (record.status) {
    case "closed":
      return [head, ...closedBodyLines(record, outcome, t)];
    case "running":
    default:
      // v4 B-1: 对话模式轮次完成（旧 idle 折入 running）——仅标题行。
      return [head];
  }
}

/**
 * details.closedReason 防御性收窄：任意字符串 → SubagentClosedReason | undefined。
 * 旧数据/外部构造的非法值按缺失处理，交由 deriveSettlementOutcome 兜底（消费方不崩溃）。
 */
function toClosedReason(value: unknown): SubagentClosedReason | undefined {
  return CLOSED_REASONS.find((reason) => reason === value);
}

/** details.outcome 防御性收窄：仅接受三态枚举值，其余按缺失处理。 */
function toOutcome(value: unknown): RecordOutcome | undefined {
  return value === "completed" || value === "failed" || value === "cancelled" ? value : undefined;
}

/**
 * 从 message.details 防御性提取 BgNotifyRecord。
 * 结构不全（缺 status / agent）返回 undefined。
 */
function extractBgNotifyRecord(details: unknown): BgNotifyRecord | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const d = details as Record<string, unknown>;
  const status = d.status;
  const agent = d.agent;
  if (
    (status !== "closed" && status !== "running") ||
    typeof agent !== "string"
  ) {
    return undefined;
  }
  return {
    id: typeof d.id === "string" ? d.id : "",
    status,
    agent,
    model: typeof d.model === "string" ? d.model : undefined,
    result: typeof d.result === "string" ? d.result : undefined,
    error: typeof d.error === "string" ? d.error : undefined,
    closedReason: toClosedReason(d.closedReason),
    outcome: toOutcome(d.outcome),
    // [MF#1] 提取 patchFile（worktree background 完成通知携带）。
    patchFile: typeof d.patchFile === "string" ? d.patchFile : undefined,
  };
}
