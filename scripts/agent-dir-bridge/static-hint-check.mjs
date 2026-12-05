#!/usr/bin/env node
/**
 * static-hint-check.mjs —— agent-dir-bridge T6 轻量静态检查（零依赖 node 脚本）。
 *
 * 判据读的是对外可观察事实：交付的 locale 文件与组件源码（用户实际看到的文案来源），
 * 不读 mock。断言：
 * ① 新增提示 key（restartHint 族）在 zh-CN / en-US 双侧同时出现且 key 集合相等；
 * ② LoadPaths.vue 对 kind === 'skill' 有提示分支，且该分支引用 loadPaths 提示 key；
 * ③ ExtensionList.vue 引用扩展提示 key（settings.extension.restartHint）。
 *
 * 退出码：0 = 全部通过；1 = 任一断言失败（stdout 带失败明细）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const zhPath = path.join(repo, 'packages/ui/src/locale/zh-CN/settings.ts')
const enPath = path.join(repo, 'packages/ui/src/locale/en-US/settings.ts')
const loadPathsPath = path.join(repo, 'packages/ui/src/features/settings/common/LoadPaths.vue')
const extListPath = path.join(repo, 'packages/renderer/src/components/settings/extension/ExtensionList.vue')

let failed = false
function check(name, ok, detail) {
  if (ok) {
    console.log(`  ok  ${name}`)
  } else {
    failed = true
    console.error(`FAIL  ${name}\n      ${detail}`)
  }
}

const zh = fs.readFileSync(zhPath, 'utf8')
const en = fs.readFileSync(enPath, 'utf8')
const loadPaths = fs.readFileSync(loadPathsPath, 'utf8')
const extList = fs.readFileSync(extListPath, 'utf8')

// ① restartHint 族 key 双侧集合相等且非空
const keyRe = /([A-Za-z]*[rR]estartHint)\s*:/g
const keysIn = (text) => new Set([...text.matchAll(keyRe)].map((m) => m[1]))
const zhKeys = keysIn(zh)
const enKeys = keysIn(en)
const required = ['agentRestartHint', 'skillRestartHint', 'extensionRestartHint', 'restartHint']
check(
  '①a zh-CN restartHint 族 key 非空且含四个预期键',
  required.every((k) => zhKeys.has(k)),
  `zh-CN keys=${[...zhKeys].join(',')} 缺失=${required.filter((k) => !zhKeys.has(k)).join(',') || '无'}`,
)
check(
  '①b en-US restartHint 族 key 集合与 zh-CN 相等',
  zhKeys.size === enKeys.size && [...zhKeys].every((k) => enKeys.has(k)),
  `zh 唯有=${[...zhKeys].filter((k) => !enKeys.has(k)).join(',')} en 唯有=${[...enKeys].filter((k) => !zhKeys.has(k)).join(',')}`,
)

// ② LoadPaths.vue kind === 'skill' 提示分支 + 引用 skillRestartHint
check(
  "②a LoadPaths.vue 存在 kind === 'skill' 分支",
  loadPaths.includes("kind === 'skill'"),
  '源码文本不含 kind === \'skill\'',
)
check(
  '②b skill 分支引用 settings.loadPaths.skillRestartHint',
  loadPaths.includes('settings.loadPaths.skillRestartHint'),
  '未引用 skillRestartHint key',
)
check(
  '②c agent 行提示挂 testid（load-paths-restart-hint-agent，契约补齐）',
  loadPaths.includes('load-paths-restart-hint-agent'),
  'agent 分支缺 testid',
)

// ③ ExtensionList.vue 引用扩展提示 key + testid
check(
  '③a ExtensionList.vue 引用 settings.extension.restartHint',
  extList.includes('settings.extension.restartHint'),
  '未引用 restartHint key',
)
check(
  '③b ExtensionList.vue 提示挂 testid=extension-list-restart-hint',
  extList.includes('extension-list-restart-hint'),
  '缺 testid',
)

if (failed) {
  console.error('\nstatic-hint-check：存在失败项（见上 FAIL 行）')
  process.exit(1)
}
console.log('static-hint-check：全部通过（locale 双侧 key 对齐 + 组件引用在位）')
