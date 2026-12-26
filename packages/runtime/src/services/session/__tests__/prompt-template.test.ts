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
import { describe, it, expect } from 'vitest'
import { parseCommandArgs, substituteArgs } from '../../../infra/pi/prompt-template.js'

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
