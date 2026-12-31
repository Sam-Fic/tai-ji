/**
 * validate-e2e-map.mjs 单测：run 命令 env 口径检查（C1）。
 *
 * fixture 场景（内联 pool / run 命令，不依赖真实 e2e-map.json 内容漂移）：
 *   - 目标提取：cd 形态 / --filter 形态 / 根 cwd scripts 形态 / env =1|=true|=0 / 无 vitest
 *   - scope 解析：cd 精确池包键 / --filter 池包键 / @scope/name 与裸名按 basename 收敛 / 池包外 filter
 *   - 命中判定：文件精确 / 目录前缀（发布线实战漏网形态）/ packages/ 仓库相对路径 / scope 外不命中
 *   - 一致性判定：未带 env 命中即红（错误含池路径）/ 带 env 绿 / ci.runnable=false 跳过 /
 *     poolDeps 缺失或 fail-strict 出声 / 散文+命令混合形态的 env 边界（全角冒号）
 * 末组经 validate() 整表通道烟测：判定函数真实接线进校验主流程。
 */
import { describe, it, expect } from 'vitest'
import {
  extractVitestRunTargets,
  resolveScopes,
  resolvePoolHits,
  validateRunEnvConsistency,
  validateScope,
  loadPoolRegistry,
  validate,
} from '../validate-e2e-map.mjs'

/** 内联 fixture：最小池登记（键 = 仓库相对包目录，值 = 包相对测试文件路径） */
const POOL = {
  'packages/runtime': [
    'src/__tests__/equivalence/equivalence-bundle.test.ts',
    'src/services/session/subagent-stream/__tests__/subagent-raw-stdout.real.test.ts',
  ],
  'packages/zcode-session-source': ['src/__tests__/read-schema-version.test.ts'],
}

describe('extractVitestRunTargets', () => {
  it('无 vitest 调用 → hasVitest=false，env 判定照常', () => {
    const r = extractVitestRunTargets('npx playwright test --project=electron-smoke')
    expect(r.hasVitest).toBe(false)
    expect(r.targets).toEqual([])
    expect(r.hasEnv).toBe(false)
  })

  it('cd 形态：收集文件目标，遇 && 截断', () => {
    const r = extractVitestRunTargets(
      'cd packages/runtime && npx vitest run src/__tests__/a.test.ts src/__tests__/b.test.ts && echo done',
    )
    expect(r.hasVitest).toBe(true)
    expect(r.targets).toEqual(['src/__tests__/a.test.ts', 'src/__tests__/b.test.ts'])
  })

  it('--filter 形态：跳过旗标与其取值，收集路径形 token', () => {
    const r = extractVitestRunTargets(
      'pnpm --filter @taiji/runtime exec vitest run --config custom/vitest.config.ts src/__tests__/a.test.ts',
    )
    expect(r.targets).toEqual(['src/__tests__/a.test.ts'])
  })

  it('env 前缀三形态：=1 / =true 判有，=0 判无', () => {
    expect(extractVitestRunTargets('TAIJI_TEST_INTEGRATION=1 npx vitest run src/a.test.ts').hasEnv).toBe(true)
    expect(extractVitestRunTargets('TAIJI_TEST_INTEGRATION=true npx vitest run src/a.test.ts').hasEnv).toBe(true)
    expect(extractVitestRunTargets('TAIJI_TEST_INTEGRATION=0 npx vitest run src/a.test.ts').hasEnv).toBe(false)
  })

  it('散文+命令混合形态：env 紧跟全角冒号仍判有（E2E-INTEG-35 首跑实证）', () => {
    const r = extractVitestRunTargets(
      '前置：pnpm --filter @zhushanwen/zcode-session-source build。执行：TAIJI_TEST_INTEGRATION=1 pnpm --filter @zhushanwen/zcode-session-source exec vitest run src/__tests__/read-schema-version.test.ts',
    )
    expect(r.hasEnv).toBe(true)
    expect(r.targets).toEqual(['src/__tests__/read-schema-version.test.ts'])
  })

  it('根 cwd scripts 目标照常收集（池外目标由命中判定自然放行）', () => {
    const r = extractVitestRunTargets('npx vitest run scripts/__tests__/a.test.mjs scripts/__tests__/b.test.mjs')
    expect(r.targets).toEqual(['scripts/__tests__/a.test.mjs', 'scripts/__tests__/b.test.mjs'])
  })
})

describe('resolveScopes', () => {
  it('cd 池包键精确命中；cd 池外目录不入 scope', () => {
    expect([...resolveScopes('cd packages/runtime && npx vitest run src/a.test.ts', POOL)]).toEqual([
      'packages/runtime',
    ])
    expect([...resolveScopes('cd docs && npx vitest run src/a.test.ts', POOL)]).toEqual([])
  })

  it('--filter @scope/name 与裸名按池包目录 basename 收敛', () => {
    expect([...resolveScopes('pnpm --filter @taiji/runtime exec vitest run src/a.test.ts', POOL)]).toEqual([
      'packages/runtime',
    ])
    expect([...resolveScopes('pnpm --filter runtime exec vitest run src/a.test.ts', POOL)]).toEqual([
      'packages/runtime',
    ])
  })

  it('--filter 池包外包名不产生 scope', () => {
    expect([...resolveScopes('pnpm --filter @taiji/frontend exec vitest run src/a.test.ts', POOL)]).toEqual([])
  })
})

describe('resolvePoolHits', () => {
  it('文件 token 在 scope 内精确命中', () => {
    const hits = resolvePoolHits(['src/__tests__/read-schema-version.test.ts'], ['packages/zcode-session-source'], POOL)
    expect(hits).toEqual([
      { token: 'src/__tests__/read-schema-version.test.ts', poolPath: 'packages/zcode-session-source/src/__tests__/read-schema-version.test.ts', kind: 'file' },
    ])
  })

  it('目录 token 按前缀展开命中（发布线实战漏网形态）', () => {
    const hits = resolvePoolHits(['src/__tests__/equivalence'], ['packages/runtime'], POOL)
    expect(hits[0].kind).toBe('dir')
    expect(hits[0].poolPath).toBe('packages/runtime/src/__tests__/equivalence/equivalence-bundle.test.ts')
  })

  it('packages/ 前缀仓库相对路径跨池包对账', () => {
    const hits = resolvePoolHits(
      ['packages/runtime/src/services/session/subagent-stream/__tests__/subagent-raw-stdout.real.test.ts'],
      [],
      POOL,
    )
    expect(hits).toHaveLength(1)
    expect(hits[0].kind).toBe('file')
  })

  it('scope 外目标与池外目标零命中', () => {
    expect(resolvePoolHits(['src/__tests__/subagent-raw-stdout-elsewhere.test.ts'], ['packages/runtime'], POOL)).toEqual([])
    expect(resolvePoolHits(['scripts/__tests__/a.test.mjs'], [], POOL)).toEqual([])
  })
})

describe('validateRunEnvConsistency', () => {
  const baseRule = {
    id: 'E2E-X-99',
    run: 'cd packages/zcode-session-source && npx vitest run src/__tests__/read-schema-version.test.ts',
  }

  it('未带 env 命中池登记 → 一条红，错误含池路径与恢复动作', () => {
    const errors = []
    validateRunEnvConsistency(baseRule, 'E2E-X-99', errors, { pkgs: POOL })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('packages/zcode-session-source/src/__tests__/read-schema-version.test.ts')
    expect(errors[0]).toContain('TAIJI_TEST_INTEGRATION=1')
  })

  it('带 env 前缀 → 绿', () => {
    const errors = []
    validateRunEnvConsistency(
      { ...baseRule, run: 'cd packages/zcode-session-source && TAIJI_TEST_INTEGRATION=1 npx vitest run src/__tests__/read-schema-version.test.ts' },
      'E2E-X-99',
      errors,
      { pkgs: POOL },
    )
    expect(errors).toEqual([])
  })

  it('ci.runnable=false 的规则跳过（CI 执行消费者不会运行该命令）', () => {
    const errors = []
    validateRunEnvConsistency({ ...baseRule, ci: { runnable: false, skipReason: 'x' } }, 'E2E-X-99', errors, {
      pkgs: POOL,
    })
    expect(errors).toEqual([])
  })

  it('poolDeps 缺失 / fail-strict 错误 → 各出一条声（不静默放行）', () => {
    const a = []
    validateRunEnvConsistency(baseRule, 'E2E-X-99', a, undefined)
    expect(a).toHaveLength(1)
    const b = []
    validateRunEnvConsistency(baseRule, 'E2E-X-99', b, { error: '登记表读取失败' })
    expect(b[0]).toContain('登记表读取失败')
  })

  it('非 vitest 命令与池外目标零干扰', () => {
    const a = []
    validateRunEnvConsistency({ id: 'E2E-X-98', run: 'npx playwright test e2e/x.spec.ts' }, 'E2E-X-98', a, {
      pkgs: POOL,
    })
    validateRunEnvConsistency({ ...baseRule, run: 'npx vitest run scripts/__tests__/a.test.mjs' }, 'E2E-X-99', a, {
      pkgs: POOL,
    })
    expect(a).toEqual([])
  })
})

describe('validate 整表通道（poolDeps 接线烟测）', () => {
  it('最小合法登记表 + 池内目标未带 env → validate 报同一条红', () => {
    const data = {
      _meta: { fields: { run: '命令' }, consumers: ['x'] },
      rules: [
        {
          id: 'E2E-T-01',
          summary: 's',
          run: 'cd packages/runtime && npx vitest run src/__tests__/equivalence/equivalence-bundle.test.ts',
          owner: 'o',
          layer: 'L1',
          trigger: 'on-diff',
          serial: false,
          scope: ['packages/runtime/src/**'],
          assets: [{ kind: 'script', ref: 'package.json' }],
          authority: 'docs/TEST-STRATEGY.md',
        },
      ],
    }
    const errors = validate(data, { pkgs: POOL })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('E2E-T-01')
  })
})

describe('validateScope（精确路径存在性）', () => {
  it('精确路径磁盘不存在 → 红（死触发范围）', () => {
    const errors = []
    validateScope({ scope: ['packages/runtime/src/services/session/user-key-registry.ts'] }, 'E2E-X-01', errors)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('磁盘不存在')
  })

  it('精确路径存在与 /** 通配（不查存在性） → 绿', () => {
    const errors = []
    validateScope({ scope: ['package.json', 'packages/runtime/src/**'] }, 'E2E-X-02', errors)
    expect(errors).toEqual([])
  })
})

describe('loadPoolRegistry（真实登记表烟测）', () => {
  it('真实 test-guard/integration-fs-pool.json 可加载且形态合法', () => {
    const deps = loadPoolRegistry()
    expect(deps.error).toBeUndefined()
    expect(Object.keys(deps.pkgs).length).toBeGreaterThan(0)
    for (const [dir, entries] of Object.entries(deps.pkgs)) {
      // 池包键 = 仓库相对目录（packages/* 为主，另有 apps/electron/main 与
      // extensions/* 双池先例——不收窄前缀断言，防登记面扩容时烟测假红）
      expect(dir).not.toMatch(/^[/~]/)
      expect(Array.isArray(entries)).toBe(true)
      expect(entries.every((e) => typeof e === 'string')).toBe(true)
    }
  })
})
