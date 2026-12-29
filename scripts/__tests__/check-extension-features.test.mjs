/**
 * trellis-case:case-b-manifest-01
 * mandatory-extensions.json features 声明结构校验（scripts/lib/extension-features.mjs）单测。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { EXTENSION_FEATURE_ID_PATTERN, validateMandatoryFeatures } from '../lib/extension-features.mjs'
import {
  EXTENSION_FEATURE_ID_PATTERN as TS_FEATURE_ID_PATTERN,
  validateExtensionFeatureDeclarations,
} from '../../packages/shared/src/extension-features.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')


/** TS 侧（runtime 启动用 validateExtensionFeatureDeclarations）对 entries 的等价结果：逐条 features 展平问题。 */
function tsValidateEntries(entries) {
  const problems = []
  for (const entry of entries) {
    if (typeof entry.features === 'undefined') continue
    const name = typeof entry.name === 'string' ? entry.name : '(unnamed)'
    for (const problem of validateExtensionFeatureDeclarations(entry.features)) problems.push(`${name}: ${problem}`)
  }
  return problems
}

describe('validateMandatoryFeatures', () => {
  it('合法 features 通过；无 features 条目通过', () => {
    expect(
      validateMandatoryFeatures([
        { name: 'plain', description: 'd', tier: 'feature' },
        {
          name: '@zhushanwen/pi-goal',
          description: 'd',
          tier: 'feature',
          features: [
            { id: 'plan', label: 'Plan mode', default: true },
            { id: 'networkProxy', label: 'Network proxy', default: false },
          ],
        },
      ]),
    ).toEqual([])
  })

  it('features 非数组报错', () => {
    expect(validateMandatoryFeatures([{ name: 'x', features: { id: 'a' } }])).toEqual([
      'x: features 必须是数组',
    ])
  })

  it('重复 id / 缺 label / default 非布尔 / id 非 camelCase / 未知字段逐条报错', () => {
    const problems = validateMandatoryFeatures([
      {
        name: 'pkg',
        features: [
          { id: 'plan', label: 'A', default: true },
          { id: 'plan', label: 'B', default: false },
          { id: 'Bad', label: 'l', default: true },
          { id: 'noLabel', default: true },
          { id: 'badDefault', label: 'l', default: 'true' },
          { id: 'extra', label: 'l', default: true, foo: 1 },
          'nope',
        ],
      },
    ])
    expect(problems).toEqual(
      expect.arrayContaining([
        'pkg: features[1].id 重复: plan',
        expect.stringContaining('pkg: features[2].id'),
        'pkg: features[3].label 必须是非空字符串',
        'pkg: features[4].default 必须是布尔',
        'pkg: features[5] 含未知字段 foo',
        'pkg: features[6] 必须是对象',
      ]),
    )
    expect(problems).toHaveLength(6)
  })

  it('TS 实现与 mjs 实现规则对拍（同一 fixture 矩阵：有效/无效判定与问题条数一致）', () => {
    expect(TS_FEATURE_ID_PATTERN.source).toBe(EXTENSION_FEATURE_ID_PATTERN.source)
    const fixtures = [
      [{ name: 'plain', description: 'd', tier: 'feature' }],
      [{ name: 'pkg', features: [{ id: 'plan', label: 'P', default: true }, { id: 'networkProxy', label: 'N', default: false }] }],
      [{ name: 'pkg', features: { id: 'a' } }],
      [{ name: 'pkg', features: [{ id: 'plan', label: 'A', default: true }, { id: 'plan', label: 'B', default: true }] }],
      [{ name: 'pkg', features: [{ id: 'Bad', label: 'l', default: true }] }],
      [{ name: 'pkg', features: [{ id: 'x', default: true }] }],
      [{ name: 'pkg', features: [{ id: 'x', label: 'l', default: 'yes' }] }],
      [{ name: 'pkg', features: [{ id: 'x', label: 'l', default: true, extra: 1 }] }],
      [{ name: 'pkg', features: ['not-object'] }],
      [{ name: 'pkg', features: [{ id: 'ok', label: 'l', default: false }, { id: 'bad-id', label: '', default: 1 }] }],
    ]
    for (const entries of fixtures) {
      const tsProblems = tsValidateEntries(entries)
      const mjsProblems = validateMandatoryFeatures(entries)
      expect(tsProblems.length > 0, `valid parity: ${JSON.stringify(entries)}`).toBe(mjsProblems.length > 0)
      expect(tsProblems.length, `problem-count parity: ${JSON.stringify(entries)}`).toBe(mjsProblems.length)
    }
  })

  it('真仓 mandatory-extensions.json 现况 0 problems', () => {
    const entries = JSON.parse(
      readFileSync(join(ROOT, 'packages/shared/src/mandatory-extensions.json'), 'utf-8'),
    )
    expect(validateMandatoryFeatures(entries)).toEqual([])
  })
})
