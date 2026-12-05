#!/usr/bin/env node
/**
 * G2-F10 / G3-15 回归：深度分析区块必须渲染 error 与重试入口（失败可见）。
 *
 * 静态断言（模板源码）：删除文案后必须转红。
 */
import { readFileSync } from 'node:fs'

const file = 'packages/renderer/src/components/settings/usage/UsageAnalysisSection.vue'
const src = readFileSync(file, 'utf8')
// 取「首个 <template> 到最后一个 </template>」：内层 <template v-if> 会截断非贪婪匹配
// （项目已知坑，见 taste-lint no-native-html-elements 同款注释）
const template = src.slice(src.indexOf('<template>'), src.lastIndexOf('</template>'))
// 断言「存在错误分支 + 该分支内可见 error 值 + 提供重试入口」——
// 不引用具体代码行原文（那样删掉该行连断言一起消失，变异后仍绿）
const checks = [
  ['模板存在 error 条件分支', /v-(else-)?if="error"/.test(template)],
  ['错误分支渲染 error 值', /\{\{ *error *\}\}/.test(template)],
  ['提供重试入口', /@click="refresh"/.test(template)],
]
let failures = 0
for (const [name, ok] of checks) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
  if (!ok) failures++
}
console.log(failures === 0 ? 'error-visible-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
