/**
 * 入口态 fail-fast 断言（Interface tool 层共用）。
 *
 * 文案逐字与既有实现一致（行为契约，改动即换用户的纠错路径）。
 *
 * 层归属：Shared（无 Pi 依赖，仅 SLUG_MAX_LENGTH 一个既有单源）。
 *（原 assertEntryTimeBudget / MAX_TIMER_DELAY_MS 已随 workflow run 级时间预算
 * 机制删除；assertEntryTokenBudget 已随预算词表收口删除——tokens 预算面随
 * workflow2 运行面退役，入口无 tokens 字段可断。）
 */

import { SLUG_MAX_LENGTH } from "./run-vocabulary.ts";

/**
 * slug 长度入口断言（schema maxLength 是第一道关卡，本函数是运行时第二道）。
 *
 * `examples` 由调用方给出（两个 tool 既有文案各自保留示例词——逐字不变），
 * 只影响文案尾巴，不影响判定。
 *
 * @throws Error 当 slug 非 undefined 且长度超出 SLUG_MAX_LENGTH
 */
export function assertSlugWithinLimit(
  slug: string | undefined,
  examples: readonly [string, string],
): void {
  if (slug !== undefined && slug.length > SLUG_MAX_LENGTH) {
    throw new Error(
      `slug exceeds ${SLUG_MAX_LENGTH} chars (got ${slug.length}). ` +
        `Shorten to a kebab-case label, e.g. "${examples[0]}", "${examples[1]}".`,
    );
  }
}
