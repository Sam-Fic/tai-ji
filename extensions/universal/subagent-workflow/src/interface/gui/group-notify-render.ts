// src/interface/gui/group-notify-render.ts
//
// 组交付通知的 pi TUI 对话流渲染器。
// pi.registerMessageRenderer("subagent-group-notify", ...) 注册（conformance D21：
// 此前只注册 bg-notify 一族，pi 独立形态走缺省 custom 渲染；taiji 面不受影响——
// GUI 侧 folded-notice 自有渲染）。
//
// 渲染内容（紧凑两行，紫色背景 + 圆角边框，与 bg-notify 同款视觉族）：
//   ╭──────────────────────────────────────────────────────╮
//   │ ✓ group "review-r1" delivery #1 — 3 member(s): ok 3  │
//   │   <resultFile 绝对路径>                                │
//   ╰──────────────────────────────────────────────────────╯
//
// 成败统计从 details.members[].status 现算（details 不携带聚合计数字段——契约
// SubagentGroupNotifyProducer）；details 异常 → 返回 undefined 走 pi 默认渲染兜底。

import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

import { BorderedBgBox } from "./bg-notify-render.ts";
import { truncLine } from "../tui/tui-kit.ts";
import type { ThemeLike } from "../format/format.ts";

/** 头行最大显示宽度：容纳图标 + 契约上限 35 字符的组 id + 完整成败统计段
 *  （`✓ group "<35>" — delivery #N — M member(s): ok A / failed B / cancelled C` ≈ 103 可视列）。 */
const HEAD_MAX_WIDTH = 104;
/** 头行固定段的可视宽度：图标 + 空格 + `group ""` 引号包裹（组名之外的全部非统计字符）。 */
const HEAD_ICON_WIDTH = 2;
const HEAD_FIXED_WIDTH = HEAD_ICON_WIDTH + 'group ""'.length;
/** 正文行（文件路径）最大显示宽度。 */
const BODY_MAX_WIDTH = 80;

/**
 * 从 message.details 防御性提取渲染判据（成败统计从 members[].status 现算）。结构不全
 * （缺 groupId / delivery / resultFile / members 数组）返回 undefined 走默认渲染。
 */
function extractGroupNotifyRecord(details: unknown): {
  groupId: string;
  delivery: number;
  resultFile: string;
  ok: number;
  failed: number;
  cancelled: number;
} | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const d = details as Record<string, unknown>;
  if (
    typeof d.groupId !== "string" ||
    typeof d.delivery !== "number" ||
    typeof d.resultFile !== "string" ||
    !Array.isArray(d.members)
  ) {
    return undefined;
  }
  let ok = 0;
  let failed = 0;
  let cancelled = 0;
  for (const m of d.members) {
    const status = (m as { status?: unknown } | null)?.status;
    if (status === "ok") ok += 1;
    else if (status === "failed") failed += 1;
    else if (status === "cancelled") cancelled += 1;
  }
  return { groupId: d.groupId, delivery: d.delivery, resultFile: d.resultFile, ok, failed, cancelled };
}

/**
 * 渲染组交付通知（Pi MessageRenderer 契约，同 bg-notify-render）：
 * display:true 时返回 BorderedBgBox；details 异常 → undefined 走默认渲染兜底。
 */
export function renderGroupNotifyMessage(
  message: { details?: unknown },
  _options: { expanded: boolean },
  theme: Theme,
): Component | undefined {
  const t = theme as ThemeLike;
  const record = extractGroupNotifyRecord(message.details);
  if (!record) return undefined;
  // 字形同源 bg-notify：任一 failed → ✗ error；仅 cancelled → ■ muted；其余 ✓ success。
  const glyph =
    record.failed > 0
      ? { icon: "✗", color: "error" as const }
      : record.cancelled > 0
        ? { icon: "■", color: "muted" as const }
        : { icon: "✓", color: "success" as const };
  const stats = ` — delivery #${record.delivery} — ${record.ok + record.failed + record.cancelled} member(s): ok ${record.ok} / failed ${record.failed} / cancelled ${record.cancelled}`;
  // 组名按剩余预算截断（统计段优先可见）：契约允许 groupId 到 35 字符，整行尾截断会把
  // 成败统计整段切掉——组名是可识别的短标签，统计才是通知的正文。
  const nameBudget = Math.max(1, HEAD_MAX_WIDTH - stats.length - HEAD_FIXED_WIDTH);
  const head = truncLine(
    `${t.fg(glyph.color, glyph.icon)} ${t.bold(`group "${truncLine(record.groupId, nameBudget)}"`)}${t.fg("dim", stats)}`,
    HEAD_MAX_WIDTH,
  );
  const body = t.fg("dim", truncLine(record.resultFile, BODY_MAX_WIDTH));
  return new BorderedBgBox([head, body], t);
}
