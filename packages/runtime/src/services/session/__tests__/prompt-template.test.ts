/**
 * 提示模板镜像 golden 探针（prune G3-P5：承诺的防漂移行为防线）。
 *
 * 镜像依据：期望值逐条从 pi 实装推导（@earendil-works/pi-coding-agent 1.8.0
 * dist/core/prompt-templates.js 的 expandPromptTemplate 实际运行输出，2026-12-21 采样），
 * 锁 parseCommandArgs / substituteArgs / 无占位符不吞 args 三个关键行为。pi 版本 bump
 * 时若 substitution 语义漂移，本文件期望值须对照新版实装重新采样后更新（漂移不可静默）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/prompt-template.test.ts
 *
 * 对拍实装函数的 golden（防镜像漂移）= infra/pi/__tests__/pi-semantics-prompt-template-golden.test.ts。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCommandArgs, substituteArgs, expandPromptTemplateIfNeeded } from '../../../infra/pi/prompt-template.js'

describe('parseCommandArgs（bash 风格引号，pi 1.8.0 实装采样）', () => {
  it('空串 → 无参数', () => {
    expect(parseCommandArgs('')).toEqual([])
    expect(parseCommandArgs('   ')).toEqual([])
  })

  it('带引号参数保持整 token（pi 采样：/greet "a b" c → ["a b", "c"]）', () => {
    expect(parseCommandArgs('"a b" c')).toEqual(['a b', 'c'])
  })
})

describe('substituteArgs（pi 1.8.0 实装采样）', () => {
  it('空参：位置占位空替换、缺省值兜底（pi 采样："Hello $1 and ${1:-fallback}" + [] → "Hello  and fallback"）', () => {
    expect(substituteArgs('Hello $1 and ${1:-fallback}', [])).toBe('Hello  and fallback')
  })

  it('有参：位置替换与缺省值命中（pi 采样：同模板 + ["world"] → "Hello world and world"）', () => {
    expect(substituteArgs('Hello $1 and ${1:-fallback}', ['world'])).toBe('Hello world and world')
  })

  it('$ARGUMENTS/$@ 全参（pi 采样："[$ARGUMENTS] [${@:-none}]" + ["x","y"] → "[x y] [x y]"）', () => {
    expect(substituteArgs('[$ARGUMENTS] [${@:-none}]', ['x', 'y'])).toBe('[x y] [x y]')
  })

  it('参数含占位字面不递归替换（pi 语义：replacement 不二次展开）', () => {
    expect(substituteArgs('$1', ['$1'])).toBe('$1')
  })
})

describe('expandPromptTemplateIfNeeded golden（pi expandPromptTemplate 1.8.0 实装采样）', () => {
  let dir: string

  beforeAll(() => {
    dir = join(tmpdir(), `prompt-template-golden-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'no-placeholder.md'), 'no placeholders here')
    writeFileSync(join(dir, 'greet.md'), 'Hello $1 and ${1:-fallback}')
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('无占位符模板不吞 args（展开输出保留模板原文，args 不并入也不报错）', () => {
    const expanded = expandPromptTemplateIfNeeded('/golden-static aa bb', [
      { name: 'golden-static', source: 'prompt', sourceInfo: { path: join(dir, 'no-placeholder.md') } },
    ])
    expect(expanded).toBe('no placeholders here')
  })

  it('空参展开：占位空替换 + 缺省兜底（对齐 pi "Hello  and fallback"）', () => {
    const expanded = expandPromptTemplateIfNeeded('/golden-greet', [
      { name: 'golden-greet', source: 'prompt', sourceInfo: { path: join(dir, 'greet.md') } },
    ])
    expect(expanded).toBe('Hello  and fallback')
  })

  it('有参展开：位置替换（对齐 pi "Hello world and world"）', () => {
    const expanded = expandPromptTemplateIfNeeded('/golden-greet world', [
      { name: 'golden-greet', source: 'prompt', sourceInfo: { path: join(dir, 'greet.md') } },
    ])
    expect(expanded).toBe('Hello world and world')
  })

  it('非 prompt source 命令不展开（窄镜像边界：模板清单仅 source:prompt 参与）', () => {
    const expanded = expandPromptTemplateIfNeeded('/golden-greet world', [
      { name: 'golden-greet', source: 'extension', sourceInfo: { path: join(dir, 'greet.md') } },
    ])
    expect(expanded).toBe('/golden-greet world')
  })
})
