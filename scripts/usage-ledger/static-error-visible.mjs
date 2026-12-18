#!/usr/bin/env node
/**
 * G2-F10 / G3-15 回归：统计页必须渲染 error 与重试入口，入账失败计数与清除失败必须可见。
 *
 * 静态断言（模板 / 源码）：删除文案后必须转红。
 * 宿主 = UsagePage（账本拉取错误分支）与 StatsUtilityFooter（入账 failedFiles / 清除账本失败 toast）。
 */
import { readFileSync } from 'node:fs'

const page = readFileSync('packages/renderer/src/components/settings/usage/UsagePage.vue', 'utf8')
const footer = readFileSync('packages/renderer/src/components/settings/usage/StatsUtilityFooter.vue', 'utf8')
// 取「首个 <template> 到最后一个 </template>」：内层 <template v-if> 会截断非贪婪匹配
// （项目已知坑，见 taste-lint no-native-html-elements 同款注释）
const tpl = (src) => src.slice(src.indexOf('<template>'), src.lastIndexOf('</template>'))
const pageTpl = tpl(page)
const footerTpl = tpl(footer)
const footerScript = footer.slice(footer.indexOf('<script setup'))
// 断言「存在错误分支 + 该分支内可见 error 值 + 提供重试入口」——
// 不引用具体代码行原文（那样删掉该行连断言一起消失，变异后仍绿）
const checks = [
  ['页面模板存在 error 条件分支', /v-if="error"/.test(pageTpl)],
  ['错误分支渲染 error 值', /\{\{ *error *\}\}/.test(pageTpl)],
  ['错误分支提供重试入口', /@click="model\.load\(\)"/.test(pageTpl)],
  ['页脚渲染入账失败文件计数', /ingest\.failedFiles > 0/.test(footerTpl) && /ingestFailedFiles/.test(footerTpl)],
  ['页脚渲染跳过行计数', /ingest\.skippedLines > 0/.test(footerTpl)],
  ['清除账本失败走 toast 显式提示（不静默）', /catch[\s\S]*?toastError\([\s\S]*?clearFailed/.test(footerScript)],
]
let failures = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
  if (!ok) failures++
}
console.log(failures === 0 ? 'error-visible-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
