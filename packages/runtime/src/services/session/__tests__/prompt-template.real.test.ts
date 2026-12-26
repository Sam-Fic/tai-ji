/** @real-impl src/infra/pi/prompt-template.ts */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expandPromptTemplateIfNeeded } from '../../../infra/pi/prompt-template.js'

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
