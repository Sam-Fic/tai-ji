/**
 * trellis-case:case-b-manifest-01
 * mandatory-extensions.json features 声明结构校验（scripts/lib/extension-features.mjs）单测。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { validateMandatoryFeatures } from '../lib/extension-features.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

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

  it('真仓 mandatory-extensions.json 现况 0 problems', () => {
    const entries = JSON.parse(
      readFileSync(join(ROOT, 'packages/shared/src/mandatory-extensions.json'), 'utf-8'),
    )
    expect(validateMandatoryFeatures(entries)).toEqual([])
  })
})
