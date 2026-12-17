// src/shared/text-safety.ts
//
// 不可信文本出站原语——单行化（单一实现）。
//
// 为什么放在 core 而不是某个 extension：run 名（`@pi-meta` name / `workflow_run`
// 的 slug）来自仓库内容（clone 任意仓库即生效），却被渲染进「每行一条 run」的
// 工具输出（`workflow_control status`）与命令列表。这类多行文本一旦自带换行，
// 模型读到的就是**伪造出来的整行 run 记录**（实测：name 写 `evil\nwf2-… [done]`）。
// 消费点跨包——引擎的 `summaryRowOf` 是唯一摘要产出点，extension 侧还有进
// system prompt 的注入块——所以压平必须收在 core 的单一实现里，两处共用，
// 否则两份实现会各自漂移（转义/截断规则一改就只改到一半）。
//
// 与 `escapeXml` 的分工：压平只负责「不能换行」；需要进 XML 段的文本再经
// `escapeXml`（shared/xml-injection.ts）。压平后转义 = 正确顺序；先转义再压平
// 会把实体自身压坏。

/** 控制字符与空白串（C0 `\u0000-\u001f` 含 \n \r \t、C1 `\u007f-\u009f`）。 */
const CONTROL_OR_WHITESPACE_RUN = /[\u0000-\u001f\u007f-\u009f]+/g;

/**
 * 单行化：控制字符与空白串 → 单个半角空格，去首尾空白。
 *
 * 压缩而不是删除（`a\nb` 与 `ab` 是不同信息，压成 `a b` 保留可读性）；空/仅空白
 * 输入返回空串，调用方据空串判「无内容」而不是渲染空标签。
 */
export function collapseToSingleLine(raw: string): string {
  return raw.replace(CONTROL_OR_WHITESPACE_RUN, " ").trim();
}
