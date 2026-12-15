// scripts/lib/strip-comments.mjs
//
// 防线脚本共用的注释/字符串剥离 walker（单源）。
//
// 消费方：scripts/check-session-predicate-single-source.mjs（stripCommentsAndStrings——
// 注释与字符串内容一并压平，只对可执行代码判定判据字面）与 scripts/check-summary-channel.mjs
// （stripComments——只剥注释，字符串字面量按原文保留作帧类型形态判定）。
//
// 行为语义（与两脚本原内联实现逐字等价，不得漂移）：
//   - 块注释：吞到 `*/`（闭合后补一个空格占位）；未闭合到文件尾则整段吞掉零输出；
//   - 行注释：吞到行尾，换行符本身保留输出；
//   - 字符串（'/"/` 三种引号）：开引号恒保留；转义对（\ + 后一字符）两字符零输出
//     （keepStrings 两态一致）；模板字符串 `${...}` 不解析——整体按字面量内容处理
//     （保守剥离，防线判定不受影响）；
//   - keepStrings=false：引号内每字符压成空格（含闭引号）——「只对可执行代码判定」；
//     keepStrings=true：引号内字符按原文保留（含闭引号）——「字面量形态按原文判定」。
//   - 未闭合字符串：读到文件尾，内容照规则输出（与原逐字实现一致）。

/**
 * 消费一个块注释：返回注释结束后的索引与闭合补位输出。
 * 闭合（星号斜杠）→ 补一个空格；未闭合（扫到文件尾）→ 零输出（整段吞掉）。
 * 进入补位（再一个空格）由主循环在进入分支补——与原实现「进入/闭合各补一空格」逐字节等价。
 * （本文件块注释内禁止出现闭合符字面与失控反引号——会在语法上提前终止注释。）
 */
function consumeBlockComment(src, i) {
  const end = src.indexOf('*/', i + 2)
  if (end === -1) return { next: src.length, out: '' }
  return { next: end + 2, out: ' ' }
}

/** 消费一个行注释：吞到行尾（换行符不消费，由主循环按代码字符保留输出）。 */
function consumeLineComment(src, i) {
  const end = src.indexOf('\n', i + 2)
  if (end === -1) return { next: src.length }
  return { next: end }
}

/**
 * 消费一个字符串字面量（开引号已由主循环输出）：内容按 keepStrings 决定
 * 保留原文或压成空格；转义对恒两字符零输出；闭引号按同规则输出。
 */
function consumeString(src, i, quote, keepStrings) {
  let out = ''
  let j = i + 1
  while (j < src.length) {
    const ch = src[j]
    if (ch === '\\') { j += 2; continue }
    if (ch === quote) return { next: j + 1, out: keepStrings ? out + ch : out + ' ' }
    out += keepStrings ? ch : ' '
    j += 1
  }
  return { next: j, out }
}

/** walker 本体：单遍扫描，代码字符原样输出，注释与字符串按规则替换（进块注释补位含在本体）。 */
function stripSource(src, keepStrings) {
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '*') {
      const r = consumeBlockComment(src, i)
      out += ' ' // 进入补位（原实现进入/闭合各补一空格——未闭合时保底一个占位）
      out += r.out
      i = r.next
      continue
    }
    if (ch === '/' && next === '/') {
      i = consumeLineComment(src, i).next
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const r = consumeString(src, i, ch, keepStrings)
      out += ch
      out += r.out
      i = r.next
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** strip 注释（行/块）与模板/普通字符串内容——只对可执行代码判定。 */
export function stripCommentsAndStrings(src) {
  return stripSource(src, false)
}

/** 剥注释（行注释 + 块注释）——字符串内容保守保留，字面量形态按原文判定。 */
export function stripComments(src) {
  return stripSource(src, true)
}
