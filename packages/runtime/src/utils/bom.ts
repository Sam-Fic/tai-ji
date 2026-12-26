/** UTF-8 BOM（U+FEFF）码点。 */
const UTF8_BOM_CODE = 0xfeff

/**
 * 剥离文本开头的 UTF-8 BOM（U+FEFF）。无 BOM 原样返回。
 *
 * 单点收口（tail-reader-file / skill-injector / remote-access / provider-instances-store
 * 各复制过一份）：编辑器「UTF-8 with BOM」保存是常态，不剥会让首行 JSON / frontmatter
 * 判定失败。
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === UTF8_BOM_CODE ? text.slice(1) : text
}
