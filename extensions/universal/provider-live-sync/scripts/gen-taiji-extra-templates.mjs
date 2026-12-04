#!/usr/bin/env node
/**
 * gen-taiji-extra-templates.mjs —— 从编译期快照重生成 src/taiji-extra-templates.ts（附加段
 * provider 模板镜像）。
 *
 * 镜像的权威源 = packages/runtime/src/generated/builtin-providers.json 的 taijiExtra 段
 * （gen-builtin-providers.mjs 落盘）。pi 子树不能 import @taiji/shared，也不能读打包态才
 * 内联的快照，所以模板在扩展包内留一份字面量镜像；本脚本是这份镜像的唯一更新入口：
 * 快照 taijiExtra 段变化 → 跑本脚本 → 随快照同一提交入库。漏跑由
 * src/__tests__/taiji-extra-templates.test.ts 的漂移断言拦成红灯。
 *
 * 只镜像注册消费面（id / name / api / baseUrl / models），展示专用字段（authMode /
 * envVars / modelCount / logoUrl / taijiExtra）不带——镜像不是快照的第二份完整拷贝。
 *
 * 用法：
 *   node extensions/universal/provider-live-sync/scripts/gen-taiji-extra-templates.mjs          # 写入
 *   node extensions/universal/provider-live-sync/scripts/gen-taiji-extra-templates.mjs --check   # 只比对：有差异 exit 1
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PKG_DIR, '..', '..', '..')
const SNAPSHOT_PATH = join(REPO_ROOT, 'packages', 'runtime', 'src', 'generated', 'builtin-providers.json')
const OUT_PATH = join(PKG_DIR, 'src', 'taiji-extra-templates.ts')

/** 行内字面量（键去引号、双引号字符串）——叶对象（cost / thinkingLevelMap / compat / input）的形态。 */
function inline(value) {
  if (Array.isArray(value)) return `[${value.map(inline).join(', ')}]`
  if (value !== null && typeof value === 'object') {
    const body = Object.entries(value)
      .map(([k, v]) => `${k}: ${inline(v)}`)
      .join(', ')
    return `{ ${body} }`
  }
  return JSON.stringify(value)
}

function pickTemplate(provider) {
  const { id, name, api, baseUrl, models } = provider
  // 实例桥把 provider 级 api / baseUrl 当远程追加模型的缺省回落值，缺一即注册出组不出请求的定义
  if (typeof api !== 'string' || api === '' || typeof baseUrl !== 'string' || baseUrl === '') {
    throw new Error(`taijiExtra provider "${id}" 缺 provider 级 api / baseUrl——快照条目不满足模板镜像前提`)
  }
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error(`taijiExtra provider "${id}" 无模型——空模板注册出零模型 provider`)
  }
  return { id, name, api, baseUrl, models }
}

/** 模板数组 → TS 字面量正文（tab 缩进；模型对象逐行、其属性行内）。 */
function renderTemplates(templates) {
  const lines = ['[']
  for (const template of templates) {
    lines.push('\t{')
    lines.push(`\t\tid: ${JSON.stringify(template.id)},`)
    lines.push(`\t\tname: ${JSON.stringify(template.name)},`)
    lines.push(`\t\tapi: ${JSON.stringify(template.api)},`)
    lines.push(`\t\tbaseUrl: ${JSON.stringify(template.baseUrl)},`)
    lines.push('\t\tmodels: [')
    template.models.forEach((model) => {
      lines.push('\t\t\t{')
      for (const [key, value] of Object.entries(model)) {
        lines.push(`\t\t\t\t${key}: ${inline(value)},`)
      }
      lines.push('\t\t\t},')
    })
    lines.push('\t\t],')
    lines.push('\t},')
  }
  lines.push(']')
  return lines.join('\n')
}

function renderFile(templates) {
  return `/**
 * taiji 附加段 provider 模板镜像（provider-instances 设计 G5：opendesign 类 taiji 自建内置
 * provider 的实例模型源之一「模板快照」）。
 *
 * 本文件由 scripts/gen-taiji-extra-templates.mjs 生成，禁止手改——权威源 = 编译期快照
 * builtin-providers.json 的 taijiExtra 段。快照段变化时重跑生成脚本并随快照同一提交入库；
 * 漂移由 __tests__/taiji-extra-templates.test.ts 拦成红灯。
 *
 * 为什么是镜像而不是 import：快照在 runtime 包的生成目录里，pi 子树不能 import @taiji/shared
 * （包边界 + check-pi-subtree-shared-imports 源码级拦截），打包态快照只内联在 runtime bundle
 * 中、磁盘上没有可读副本。实例桥（instances-bridge.ts）在同进程内直接消费本常量。
 *
 * 只镜像注册消费面：id / name / api / baseUrl / models。模型条目保持快照 summarizeModel 的
 * 11 键原形（可选字段以 null 表示未声明）——剥 null 与缺省值填充在 taiji-extra-models.ts
 * 的归一处统一做，这里不做任何变换，镜像才逐字段可比对。
 */

import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/**
 * pi 扩展注册用的 chat 模型定义。pi 主入口只导出三变体联合类型 ProviderModelConfig
 * （chat / image / classifier），chat 变体 ProviderChatModelConfig 不经主入口导出，按 type 收窄得到。
 */
export type ProviderChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

/**
 * 快照模型摘要的形态（与 builtin-providers.json providers[].models[] 同构）：可选字段允许
 * null = 快照对该字段写「未声明」。
 */
export type TaijiExtraTemplateModel = {
	id: string;
	name: string;
	api?: string;
	baseUrl?: string;
	reasoning: boolean;
	input: ProviderChatModelConfig["input"];
	cost?: ProviderChatModelConfig["cost"] | null;
	contextWindow: number;
	maxTokens?: number | null;
	thinkingLevelMap?: ProviderChatModelConfig["thinkingLevelMap"] | null;
	compat?: ProviderChatModelConfig["compat"] | null;
};

/** 附加段 provider 模板（注册消费面投影）。 */
export type TaijiExtraTemplate = {
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	models: TaijiExtraTemplateModel[];
};

/** 全部 taijiExtra 模板（顺序 = 快照顺序）。 */
export const TAIJI_EXTRA_TEMPLATES: readonly TaijiExtraTemplate[] = ${renderTemplates(templates)};
`
}

function main() {
  const checkOnly = process.argv.includes('--check')
  const snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'))
  const templates = (snapshot.providers ?? [])
    .filter((provider) => provider.taijiExtra === true)
    .map(pickTemplate)
  if (templates.length === 0) {
    console.error(`[gen-taiji-extra-templates] 快照无 taijiExtra 条目：${SNAPSHOT_PATH}`)
    process.exit(1)
  }
  const next = renderFile(templates)
  if (checkOnly) {
    const current = existsSync(OUT_PATH) ? readFileSync(OUT_PATH, 'utf8') : null
    if (current !== next) {
      console.error(`[gen-taiji-extra-templates] 镜像与快照不一致：${OUT_PATH}`)
      console.error('  恢复动作：node extensions/universal/provider-live-sync/scripts/gen-taiji-extra-templates.mjs 重生成并提交')
      process.exit(1)
    }
    console.log('[gen-taiji-extra-templates] 镜像与快照一致')
    return
  }
  const unchanged = existsSync(OUT_PATH) && readFileSync(OUT_PATH, 'utf8') === next
  if (!unchanged) writeFileSync(OUT_PATH, next)
  const summary = templates.map((t) => `${t.id}(${t.models.length})`).join(', ')
  console.log(`[gen-taiji-extra-templates] ${unchanged ? 'unchanged, skip rewrite' : 'wrote'} -> ${OUT_PATH} [${summary}]`)
}

main()
