/**
 * check-ci-gate-parity.mjs 单测：ci.yml 步骤解析 + 双向对账判定。
 *
 * fixture 场景（内联 yaml / registry / surfaceContents，不依赖真实 ci.yml 内容漂移）：
 *   - 解析：job 圈定 / 两种 step name 形态 / 块标量 run 记 <block> / uses-only 不产出 /
 *     key = job::name
 *   - 对账：CI 步骤未登记 / 登记过期（CI 步已删）/ 锚点失配 / kind 非法 /
 *     local 缺 surfaces / ci-only 与 infra 缺 reason / surface 名非法 / 执行面读取失败
 * 末组烟测加载真实登记表与真实执行面文件（防登记表与脚本结构漂移无信号）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCiSteps, verifyParity, SURFACE_FILES } from '../check-ci-gate-parity.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(SCRIPT_DIR, '..', '..')

/** 内联 yaml：覆盖 job 圈定与三种 run 形态 */
const FIXTURE_YAML = `name: CI
jobs:
  lint:
    name: Lint
    steps:
      - name: Install dependencies
        run: pnpm install --frozen-lockfile
      - name: ESLint
        id: eslint
        continue-on-error: true
        run: pnpm run lint
      - name: Aggregate results
        if: always()
        run: |
          failed=0
          exit $failed
  typecheck:
    name: TypeCheck
    steps:
      - name: TypeCheck - runtime
        id: typecheck-runtime
        continue-on-error: true
        run: pnpm --filter @taiji/runtime run typecheck
      - name: Upload artifacts
        uses: actions/upload-artifact@v4
        with:
          name: x
`

const FIXTURE_REGISTRY = {
  steps: {
    'lint::Install dependencies': { kind: 'infra', reason: '依赖安装' },
    'lint::ESLint': { kind: 'local', surfaces: [{ surface: 'premerge', anchor: 'run_step "lint"' }] },
    'lint::Aggregate results': { kind: 'aggregate' },
    'typecheck::TypeCheck - runtime': {
      kind: 'ci-only',
      reason: '小包类型面，CI 权威',
      structural: true,
    },
  },
}

const FIXTURE_SURFACES = { premerge: 'run_step "lint" node\nrun_step "test:runtime"\n' }

describe('parseCiSteps', () => {
  it('提取全部带 run: 的步骤，key = job::name', () => {
    const steps = parseCiSteps(FIXTURE_YAML)
    expect(steps.map((s) => s.key)).toEqual([
      'lint::Install dependencies',
      'lint::ESLint',
      'lint::Aggregate results',
      'typecheck::TypeCheck - runtime',
    ])
  })

  it('块标量 run 记 <block>；uses-only 步骤不产出条目', () => {
    const steps = parseCiSteps(FIXTURE_YAML)
    const agg = steps.find((s) => s.key === 'lint::Aggregate results')
    expect(agg.run).toBe('<block>')
    expect(steps.find((s) => s.name === 'Upload artifacts')).toBeUndefined()
  })
})

describe('verifyParity', () => {
  const ciSteps = () => parseCiSteps(FIXTURE_YAML)

  it('全量登记 + 锚点命中 → 零错误', () => {
    expect(verifyParity(ciSteps(), FIXTURE_REGISTRY, FIXTURE_SURFACES)).toEqual([])
  })

  it('CI 新步骤未登记 → 红一条（含恢复指引）', () => {
    const reg = { steps: { ...FIXTURE_REGISTRY.steps } }
    delete reg.steps['lint::ESLint']
    const errors = verifyParity(ciSteps(), reg, FIXTURE_SURFACES)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('lint::ESLint')
    expect(errors[0]).toContain('未登记')
  })

  it('登记指向已删除的 CI 步骤 → 红一条（登记过期）', () => {
    const reg = {
      steps: {
        ...FIXTURE_REGISTRY.steps,
        'lint::Removed Step': { kind: 'ci-only', reason: 'x', structural: true },
      },
    }
    const errors = verifyParity(ciSteps(), reg, FIXTURE_SURFACES)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('登记过期')
  })

  it('锚点失配 → 红一条（本地执行面漂移）', () => {
    const reg = {
      steps: {
        ...FIXTURE_REGISTRY.steps,
        'lint::ESLint': { kind: 'local', surfaces: [{ surface: 'premerge', anchor: '不存在的锚点串' }] },
      },
    }
    const errors = verifyParity(ciSteps(), reg, FIXTURE_SURFACES)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('锚点失配')
  })

  it('形态非法族：kind 非法 / local 缺 surfaces / ci-only 缺 reason / surface 名非法 / 执行面读取失败', () => {
    const reg = {
      steps: {
        'lint::Install dependencies': { kind: 'infra' },
        'lint::ESLint': { kind: 'local' },
        'lint::Aggregate results': { kind: 'weird' },
        'typecheck::TypeCheck - runtime': { kind: 'ci-only' },
      },
    }
    const errors = verifyParity(ciSteps(), reg, { premerge: FIXTURE_SURFACES.premerge })
    const joined = errors.join('\n')
    expect(joined).toContain('kind=infra 须给非空 reason')
    expect(joined).toContain('kind=local 须给非空 surfaces')
    expect(joined).toContain('kind 非法')
    expect(joined).toContain('kind=ci-only 须给非空 reason')
  })

  it('surface 名非法与执行面内容缺失各自出声', () => {
    const reg = {
      steps: {
        'lint::ESLint': { kind: 'local', surfaces: [{ surface: 'bogus', anchor: 'x' }] },
        'typecheck::TypeCheck - runtime': {
          kind: 'local',
          surfaces: [{ surface: 'quality-gates', anchor: 'any' }],
        },
      },
    }
    const errors = verifyParity(ciSteps(), reg, FIXTURE_SURFACES)
    expect(errors.some((e) => e.includes('surface 非法'))).toBe(true)
    expect(errors.some((e) => e.includes('本地执行面文件读取失败'))).toBe(true)
  })

  it('登记表结构非法 → 单条结构错误', () => {
    expect(verifyParity(ciSteps(), {}, FIXTURE_SURFACES)).toHaveLength(1)
  })
})

describe('真实文件烟测（登记表 ↔ 执行面漂移防线）', () => {
  it('真实 ci.yml 解析出步骤集（>80 条）', () => {
    const steps = parseCiSteps(readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf-8'))
    expect(steps.length).toBeGreaterThan(80)
    expect(steps.every((s) => s.key.includes('::'))).toBe(true)
  })

  it('SURFACE_FILES 四个执行面文件全部存在', () => {
    for (const file of Object.values(SURFACE_FILES)) {
      expect(() => readFileSync(join(REPO_ROOT, file), 'utf-8')).not.toThrow()
    }
  })
})
