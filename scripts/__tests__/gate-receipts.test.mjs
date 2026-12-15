// scripts/__tests__/gate-receipts.test.mjs
//
// gate-receipts.mjs（G2-2 Head-Receipt Protocol 单源读写库）的单测：
// - 默认组：纯函数 + 全内存假 deps（零 fs 调用），覆盖协议矩阵——producedAt 不参与判定
//   （ADR-0190 锁定）/ 逐字段 miss reason / 短路求值 / 脏树 / base 分档 / L0 / args 顺序无关 /
//   env 键集通配与宿主键剥离 / missing 输入，以及对账测试（HOST_ONLY_ENV_KEYS 三方逐项相等、
//   SHARED_INPUT_FILES 源文本对账、env 键集登记表全覆盖）。
// - 集成组（TAIJI_TEST_INTEGRATION 门控）：真实 CLI 往返——mkdtemp 内 git init 真仓，
//   spawnSync 真 CLI 写收据再检查复用，追加 commit 后 miss head-mismatch。真子进程属
//   TEST-STRATEGY 第③档事实，按「新写测试判据」挂集成门控（docs/TEST-STRATEGY.md）。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../test-guard/integration-gate.ts'
import { extractArrayKeys } from '../check-host-strip-env-keys-sync.mjs'
import {
  HOST_ONLY_ENV_KEYS,
  RECEIPT_GATE_SPECS,
  TEST_GROWTH_SHARED_INPUT_FILES,
  checkReceipt,
  computeEnvSignature,
  computeInputFingerprint,
  receiptsDir,
  writeReceipt,
} from '../gate-receipts.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')

// env 键集 fixture（与 test-guard/receipt-env-keys.json 同内容；对账测试锁定两者相等，
// 防 fixture 与 SSOT 漂移后默认组在错误键集上全绿）
const ENV_KEYS_FIXTURE = {
  _doc: 'fixture（与 test-guard/receipt-env-keys.json 对账）',
  gates: {
    coverage: ['TAIJI_TEST_INTEGRATION', 'TAIJI_SKIP_REAL_PI', 'TAIJI_VITEST_MAX_WORKERS', 'TAIJI_COVERAGE_GATE_SERIAL', 'TAIJI_TEST_DOMAIN', 'NODE_OPTIONS', 'nodeVersion', 'pnpmVersion'],
    metrics: ['NODE_OPTIONS', 'nodeVersion', 'pnpmVersion'],
    'test-growth': ['NODE_OPTIONS', 'nodeVersion', 'pnpmVersion', 'machineClass'],
    'typecheck:*': ['NODE_OPTIONS', 'nodeVersion', 'pnpmVersion'],
    lint: ['NODE_OPTIONS', 'nodeVersion', 'pnpmVersion'],
    'test-suite:*': ['TAIJI_SKIP_REAL_PI', 'TAIJI_TEST_INTEGRATION', 'TAIJI_TEST_DOMAIN', 'NODE_OPTIONS', 'nodeVersion', 'pnpmVersion'],
    'pr-pre-merge': ['TAIJI_SKIP_REAL_PI', 'TAIJI_TEST_INTEGRATION', 'TAIJI_TEST_DOMAIN', 'TAIJI_E2E_UPDATER', 'ENGINE_CONFORMANCE_LIVE', 'TAIJI_PI_LIVE', 'REAL_PI', 'PR_PRE_MERGE_SKIP_BUILD', 'NODE_OPTIONS', 'nodeVersion', 'pnpmVersion'],
  },
}

/**
 * 全内存假 deps：仓库文件表 relFiles（仓根相对）+ 收据表 absFiles（绝对路径）。
 * writeAtomic 写 absFiles、readJson/hashFile/exists 双表查询——write→check 往返零 fs。
 * calls 计数用于短路断言（head 不等时 hashFile 调用数为 0 等）。
 */
function makeFakeDeps(overrides = {}) {
  const relFiles = new Map()
  const absFiles = new Map()
  const calls = { hashFile: 0, readJson: 0, writeAtomic: 0, run: 0, listFiles: 0 }
  const state = { head: 'a'.repeat(40), mergeBase: 'b'.repeat(40), statusOutput: '', runStatus: 0 }
  const sha = (s) => createHash('sha256').update(s).digest('hex')
  const toRel = (abs) => relative('/fake-root', abs)
  const readAny = (abs) => {
    if (absFiles.has(abs)) return absFiles.get(abs)
    const rel = toRel(abs)
    if (relFiles.has(rel)) return relFiles.get(rel)
    return null
  }
  const deps = {
    root: '/fake-root',
    env: { NODE_OPTIONS: '--max-warnings=0' },
    now: () => 0,
    git: (args) => {
      const key = args.join(' ')
      if (key === 'rev-parse HEAD') return `${state.head}\n`
      if (key === 'status --porcelain') return state.statusOutput
      if (key.startsWith('merge-base ')) return `${state.mergeBase}\n`
      throw new Error(`fake git: no route for ${key}`)
    },
    sha256: sha,
    hashFile: (abs) => {
      calls.hashFile += 1
      const content = readAny(abs)
      if (content === null) throw new Error(`ENOENT: ${abs}`)
      return sha(content)
    },
    listFiles: (patterns) => {
      calls.listFiles += 1
      const out = new Set()
      for (const pattern of patterns) {
        for (const rel of relFiles.keys()) {
          if (matchFakeGlob(pattern, rel)) out.add(rel)
        }
      }
      return [...out].sort()
    },
    readJson: (abs) => {
      calls.readJson += 1
      if (toRel(abs) === join('test-guard', 'receipt-env-keys.json')) return ENV_KEYS_FIXTURE
      const content = readAny(abs)
      if (content === null) return null
      try {
        return JSON.parse(content)
      } catch {
        return null
      }
    },
    writeAtomic: (abs, content) => {
      calls.writeAtomic += 1
      absFiles.set(abs, content)
    },
    skillDataDir: (segment, root) => `${root}/.skill-data/${segment}`,
    exists: (abs) => readAny(abs) !== null,
    hostOnlyEnvKeys: HOST_ONLY_ENV_KEYS,
    run: () => {
      calls.run += 1
      return state.runStatus
    },
    getMachineClass: () => 'FakeMachineClass,1',
    ...overrides,
  }
  return { deps, relFiles, absFiles, calls, state }
}

/** 假 listFiles 的迷你 glob（仅覆盖 RECEIPT_GATE_SPECS 用到的形态：X/** 与单段 * 通配） */
function matchFakeGlob(pattern, rel) {
  if (pattern.endsWith('/**')) return rel.startsWith(`${pattern.slice(0, -2)}`)
  if (!pattern.includes('*')) return pattern === rel
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`)
  return re.test(rel)
}

/** 预置默认门（typecheck:runtime）输入文件，write 一张收据并返回 fixtures */
function writeSampleReceipt(fx, { gate = 'typecheck:runtime', mode = 'full', args, baseRef, artifact, l0Cmd, opts = {} } = {}) {
  if (gate === 'typecheck:runtime') {
    fx.relFiles.set('packages/runtime/tsconfig.json', '{"compilerOptions":{}}')
    fx.relFiles.set('tsconfig.base.json', '{"base":true}')
    fx.relFiles.set('node_modules/.modules.yaml', 'layoutVersion: 1\n')
  }
  if (gate === 'coverage') {
    fx.relFiles.set('extension-dependencies.json', '{}')
    fx.relFiles.set('docs/testing/domain-map.json', '{}')
    fx.relFiles.set('scripts/coverage-file-exempt.json', '[]')
    fx.absFiles.set('/fake-root/.skill-data/pr-review/coverage.json', 'coverage-content') // 主产物
  }
  return writeReceipt(fx.deps, { gate, mode, args, baseRef, artifact, l0Cmd, ...opts })
}

/** 直改内存收据表中的字段（模拟篡改 / 字段漂移），返回收据绝对路径 */
function mutateReceipt(fx, gate, mutate) {
  const path = join(receiptsDir(fx.deps), `${gate}.receipt.json`)
  const receipt = JSON.parse(fx.absFiles.get(path))
  mutate(receipt)
  fx.absFiles.set(path, `${JSON.stringify(receipt, null, 2)}\n`)
  return path
}

describe('收据写读（假 deps，零 fs）', () => {
  it('producedAt 为 1970 仍 reusable（producedAt 不参与判定，ADR-0190）', () => {
    const fx = makeFakeDeps()
    const written = writeSampleReceipt(fx)
    expect(written.ok).toBe(true)
    const receipt = JSON.parse(fx.absFiles.get(written.path))
    expect(receipt.producedAt).toBe('1970-01-01T00:00:00.000Z') // deps.now()=0 → 1970
    const checked = checkReceipt(fx.deps, { gate: 'typecheck:runtime', mode: 'full' })
    expect(checked.reusable).toBe(true)
    expect(checked.receipt.producedAt).toBe('1970-01-01T00:00:00.000Z')
  })

  it('残缺 / 异版收据一律 receipt-malformed（删字段不能走放行通道）', () => {
    const cases = [
      ['删 artifactHash 字段', (r) => { delete r.artifactHash }],
      ['schemaVersion 异版', (r) => { r.schemaVersion = 999 }],
      ['gate 与查询键不符', (r) => { r.gate = 'typecheck:renderer' }],
      ['worktreeClean 非布尔', (r) => { r.worktreeClean = 'true' }],
      ['inputFingerprint 非 sha256', (r) => { r.inputFingerprint = 'abc' }],
    ]
    const checkCov = (fx) => checkReceipt(fx.deps, { gate: 'coverage', mode: 'full', baseRef: 'main' })
    for (const [label, mutate] of cases) {
      const fx = makeFakeDeps()
      fx.absFiles.set('/fake-root/.skill-data/pr-review/coverage.json', 'coverage-content')
      expect(writeSampleReceipt(fx, { gate: 'coverage', baseRef: 'main', artifact: '/fake-root/.skill-data/pr-review/coverage.json' }).ok, label).toBe(true)
      mutateReceipt(fx, 'coverage', mutate)
      const checked = checkCov(fx)
      expect(checked.reusable, label).toBe(false)
      expect(checked.reason, label).toBe('receipt-malformed')
      // 删字段 + 替换主产物也不放行：形态校验先于 artifactHash 重算
      fx.absFiles.set('/fake-root/.skill-data/pr-review/coverage.json', 'tampered')
      expect(checkCov(fx).reason, `${label} + 篡改产物`).toBe('receipt-malformed')
    }
  })

  it('逐字段不等 → 对应 reason（head/base/mode/args/env/input/artifactFingerprint/artifactHash/verdict）', () => {
    // base 无关门逐字段（head 在前，已被 3 号用例覆盖短路——此处逐个从全等基线出发只改一个字段）
    const baseCases = [
      ['mode', (r) => { r.mode = 'gate' }, 'mode-mismatch'],
      ['argsSignature', (r) => { r.argsSignature = '0'.repeat(64) }, 'args-mismatch'],
      ['envSignature', (r) => { r.envSignature = '0'.repeat(64) }, 'env-mismatch'],
      ['inputFingerprint', (r) => { r.inputFingerprint = '0'.repeat(64) }, 'input-mismatch'],
      ['artifactFingerprint', (r) => { r.artifactFingerprint = '0'.repeat(64) }, 'artifact-fingerprint-mismatch'],
      ['verdict', (r) => { r.verdict = 'fail' }, 'verdict-not-pass'],
    ]
    for (const [field, mutate, reason] of baseCases) {
      const fx = makeFakeDeps()
      const written = writeSampleReceipt(fx)
      expect(written.ok, `写收据失败（${field}）`).toBe(true)
      mutateReceipt(fx, 'typecheck:runtime', mutate)
      const checked = checkReceipt(fx.deps, { gate: 'typecheck:runtime', mode: 'full' })
      expect(checked.reusable, `${field} 篡改后应不可复用`).toBe(false)
      expect(checked.reason, `${field} 篡改应报 ${reason}`).toBe(reason)
    }
    // head-mismatch / base-mismatch / artifact-hash-mismatch 各需不同门形态，单独覆盖
    const fxHead = makeFakeDeps()
    writeSampleReceipt(fxHead)
    mutateReceipt(fxHead, 'typecheck:runtime', (r) => { r.headCommit = 'f'.repeat(40) })
    expect(checkReceipt(fxHead.deps, { gate: 'typecheck:runtime', mode: 'full' }).reason).toBe('head-mismatch')

    const fxHash = makeFakeDeps()
    fxHash.absFiles.set('/fake-root/.skill-data/pr-review/coverage.json', 'coverage-content')
    expect(writeSampleReceipt(fxHash, { gate: 'coverage', baseRef: 'main', artifact: '/fake-root/.skill-data/pr-review/coverage.json' }).ok).toBe(true)
    mutateReceipt(fxHash, 'coverage', (r) => { r.artifactHash = '0'.repeat(64) })
    expect(checkReceipt(fxHash.deps, { gate: 'coverage', mode: 'full', baseRef: 'main' }).reason).toBe('artifact-hash-mismatch')
    // 主产物文件被删/内容变 → 重算不等 → 同 reason（防篡改通道的用户可观察形态）
    const fxLost = makeFakeDeps()
    fxLost.absFiles.set('/fake-root/.skill-data/pr-review/coverage.json', 'coverage-content')
    expect(writeSampleReceipt(fxLost, { gate: 'coverage', baseRef: 'main', artifact: '/fake-root/.skill-data/pr-review/coverage.json' }).ok).toBe(true)
    fxLost.absFiles.set('/fake-root/.skill-data/pr-review/coverage.json', 'tampered')
    expect(checkReceipt(fxLost.deps, { gate: 'coverage', mode: 'full', baseRef: 'main' }).reason).toBe('artifact-hash-mismatch')
  })

  it('短路求值：head 不等时不算任何指纹（hashFile/listFiles 零调用）', () => {
    const fx = makeFakeDeps()
    expect(writeSampleReceipt(fx).ok).toBe(true)
    fx.state.head = 'c'.repeat(40)
    const before = { ...fx.calls }
    const checked = checkReceipt(fx.deps, { gate: 'typecheck:runtime', mode: 'full' })
    expect(checked.reusable).toBe(false)
    expect(checked.reason).toBe('head-mismatch')
    expect(fx.calls.hashFile).toBe(before.hashFile)
    expect(fx.calls.listFiles).toBe(before.listFiles)
  })

  it('脏树：write 返回 worktree-dirty 且不落盘；check 返回 worktree-dirty', () => {
    const fx = makeFakeDeps()
    fx.state.statusOutput = ' M packages/runtime/src/x.ts\n?? scratch.txt\n'
    const written = writeSampleReceipt(fx)
    expect(written.ok).toBe(false)
    expect(written.reason).toBe('worktree-dirty')
    expect(fx.calls.writeAtomic).toBe(0) // D-dirty：不落盘
    // check 侧：先在干净树写收据，再置脏——收据存在时脏树判定命中 worktree-dirty
    //（无收据时 no-receipt 先于 worktree 判定，属正常照跑路径，不在此用例范围）
    const fx2 = makeFakeDeps()
    expect(writeSampleReceipt(fx2).ok).toBe(true)
    fx2.state.statusOutput = ' M packages/runtime/src/x.ts\n'
    const checked = checkReceipt(fx2.deps, { gate: 'typecheck:runtime', mode: 'full' })
    expect(checked.reusable).toBe(false)
    expect(checked.reason).toBe('worktree-dirty')
  })

  it('base 分档：相关门 merge-base 全等才复用；无关门恒 null，带 baseRef 反而 miss', () => {
    const fx = makeFakeDeps()
    // 主产物门不传 artifact → fail-visible（防弱收据：无 artifactHash 的产物门读侧无法防篡改）
    const weak = writeSampleReceipt(fx, { gate: 'coverage', baseRef: 'main' })
    expect(weak.ok).toBe(false)
    expect(weak.reason).toBe('artifact-required')
    expect(writeSampleReceipt(fx, { gate: 'coverage', baseRef: 'main', artifact: '/fake-root/.skill-data/pr-review/coverage.json' }).ok).toBe(true)
    expect(checkReceipt(fx.deps, { gate: 'coverage', mode: 'full', baseRef: 'main' }).reusable).toBe(true)
    fx.state.mergeBase = 'd'.repeat(40) // 基线移动
    const moved = checkReceipt(fx.deps, { gate: 'coverage', mode: 'full', baseRef: 'main' })
    expect(moved.reusable).toBe(false)
    expect(moved.reason).toBe('base-mismatch')
    const noRef = checkReceipt(fx.deps, { gate: 'coverage', mode: 'full' })
    expect(noRef.reason).toBe('base-mismatch') // 相关门不传 baseRef 无法判定

    const fxNeutral = makeFakeDeps()
    const unexpected = writeSampleReceipt(fxNeutral, { gate: 'typecheck:runtime', baseRef: 'main' })
    expect(unexpected.ok).toBe(false)
    expect(unexpected.reason).toBe('base-ref-unexpected') // 写侧 fail-visible
    expect(fxNeutral.calls.writeAtomic).toBe(0)
    expect(writeSampleReceipt(fxNeutral).ok).toBe(true)
    const withRef = checkReceipt(fxNeutral.deps, { gate: 'typecheck:runtime', mode: 'full', baseRef: 'main' })
    expect(withRef.reusable).toBe(false)
    expect(withRef.reason).toBe('base-mismatch') // 无关门给了 --base-ref 反而 miss
  })

  it('L0：非零 → write 不落盘 / check 不读收据；未提供 → l0=unavailable；通过 → pass', () => {
    const fxWrite = makeFakeDeps()
    fxWrite.state.runStatus = 1
    const failed = writeSampleReceipt(fxWrite, { l0Cmd: 'node scripts/check-dist-freshness.mjs' })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toBe('l0-fail')
    expect(fxWrite.calls.writeAtomic).toBe(0)

    const fxCheck = makeFakeDeps()
    expect(writeSampleReceipt(fxCheck).ok).toBe(true)
    const readsBefore = fxCheck.calls.readJson
    fxCheck.state.runStatus = 1
    const checked = checkReceipt(fxCheck.deps, { gate: 'typecheck:runtime', mode: 'full', l0Cmd: 'echo l0' })
    expect(checked.reusable).toBe(false)
    expect(checked.reason).toBe('l0-fail')
    expect(fxCheck.calls.readJson).toBe(readsBefore) // L0 失败不读收据

    const fxUnavailable = makeFakeDeps()
    expect(writeSampleReceipt(fxUnavailable).ok).toBe(true)
    expect(JSON.parse(fxUnavailable.absFiles.get(join(receiptsDir(fxUnavailable.deps), 'typecheck:runtime.receipt.json'))).l0).toBe('unavailable')

    const fxPass = makeFakeDeps()
    fxPass.state.runStatus = 0
    expect(writeSampleReceipt(fxPass, { l0Cmd: 'echo l0' }).ok).toBe(true)
    expect(JSON.parse(fxPass.absFiles.get(join(receiptsDir(fxPass.deps), 'typecheck:runtime.receipt.json'))).l0).toBe('pass')
  })

  it('argsSignature 与参数顺序无关：写侧等值、读侧交叉复用', () => {
    const fx1 = makeFakeDeps()
    const fx2 = makeFakeDeps()
    const w1 = writeSampleReceipt(fx1, { gate: 'coverage', baseRef: 'main', args: { 'extra-packages': 'packages/runtime', mode: 'x' }, artifact: '/fake-root/.skill-data/pr-review/coverage.json' })
    const w2 = writeSampleReceipt(fx2, { gate: 'coverage', baseRef: 'main', args: { mode: 'x', 'extra-packages': 'packages/runtime' }, artifact: '/fake-root/.skill-data/pr-review/coverage.json' })
    expect(w1.ok).toBe(true)
    expect(w2.ok).toBe(true)
    const r1 = JSON.parse(fx1.absFiles.get(w1.path))
    const r2 = JSON.parse(fx2.absFiles.get(w2.path))
    expect(r1.argsSignature).toBe(r2.argsSignature)
    // 读侧：以另一顺序传参复用第一张收据
    expect(checkReceipt(fx1.deps, { gate: 'coverage', mode: 'full', baseRef: 'main', args: { mode: 'x', 'extra-packages': 'packages/runtime' } }).reusable).toBe(true)
    // 参数值不同 → args-mismatch
    const diff = checkReceipt(fx1.deps, { gate: 'coverage', mode: 'full', baseRef: 'main', args: { mode: 'x', 'extra-packages': 'packages/renderer' } })
    expect(diff.reason).toBe('args-mismatch')
  })

  it('pr-pre-merge 复合收据：testResult 注入值入签——注入值不同 → argsSignature 不同且 check 判 args-mismatch', () => {
    // 写侧契约（pr-pre-merge.sh 复合收据 write 调用）：固定三对 --arg（mode / skipBuild / testResult），
    // testResult 是 --test-result 注入值（PASS/FAIL，其余模式空串）——同 head/env/coverage 下
    // 不同注入值必须可区分，否则读侧波次接线后即激活假复用通道
    const writePreMerge = (fx, testResult) => {
      fx.relFiles.set('scripts/pr-pre-merge.sh', '#!/usr/bin/env bash\n')
      fx.relFiles.set('tsconfig.base.json', '{"base":true}')
      fx.relFiles.set('node_modules/.modules.yaml', 'layoutVersion: 1\n')
      fx.absFiles.set('/fake-root/.skill-data/pr-review/coverage.json', 'coverage-content') // test-result modeInputs
      fx.absFiles.set('/fake-root/.skill-data/pr-review/premerge-result.json', '{"result":"PASS"}')
      return writeReceipt(fx.deps, {
        gate: 'pr-pre-merge', mode: 'test-result',
        args: { mode: 'test-result', skipBuild: '1', testResult },
        baseRef: 'main',
        artifact: '/fake-root/.skill-data/pr-review/premerge-result.json',
      })
    }
    const checkPreMerge = (fx, testResult) => checkReceipt(fx.deps, {
      gate: 'pr-pre-merge', mode: 'test-result',
      args: { mode: 'test-result', skipBuild: '1', testResult }, baseRef: 'main',
    })
    const fxPass = makeFakeDeps()
    const wPass = writePreMerge(fxPass, 'PASS')
    expect(wPass.ok).toBe(true)
    const sigPass = JSON.parse(fxPass.absFiles.get(wPass.path)).argsSignature
    // 同注入值 → 同签（写侧确定性）
    const fxAgain = makeFakeDeps()
    const wAgain = writePreMerge(fxAgain, 'PASS')
    expect(wAgain.ok).toBe(true)
    expect(JSON.parse(fxAgain.absFiles.get(wAgain.path)).argsSignature).toBe(sigPass)
    // 注入值不同 → argsSignature 不同（PASS 与 FAIL 可区分）
    const fxFail = makeFakeDeps()
    const wFail = writePreMerge(fxFail, 'FAIL')
    expect(wFail.ok).toBe(true)
    expect(JSON.parse(fxFail.absFiles.get(wFail.path)).argsSignature).not.toBe(sigPass)
    // 读侧：同 head/env/coverage 下换注入值查询 → args-mismatch 不可复用；同注入值 → 复用
    const mismatch = checkPreMerge(fxPass, 'FAIL')
    expect(mismatch.reusable).toBe(false)
    expect(mismatch.reason).toBe('args-mismatch')
    expect(checkPreMerge(fxPass, 'PASS').reusable).toBe(true)
  })

  it('env 键集通配解析：typecheck:* 生效、coverage 专属键不进 typecheck、宿主键剥离', () => {
    const base = makeFakeDeps()
    const sigTypecheck = computeEnvSignature(base.deps, 'typecheck:runtime')
    // 键集内键变化 → signature 变
    const fxNode = makeFakeDeps()
    fxNode.deps.env.NODE_OPTIONS = '--other'
    expect(computeEnvSignature(fxNode.deps, 'typecheck:runtime')).not.toBe(sigTypecheck)
    // coverage 专属键变化 → typecheck:* 不变（通配键集不含）、coverage 变
    const fxCov = makeFakeDeps()
    fxCov.deps.env.TAIJI_COVERAGE_GATE_SERIAL = '1'
    expect(computeEnvSignature(fxCov.deps, 'typecheck:runtime')).toBe(sigTypecheck)
    expect(computeEnvSignature(fxCov.deps, 'coverage')).not.toBe(computeEnvSignature(base.deps, 'coverage'))
    // 宿主键（HOST_ONLY）剥离：变化不产生任何门的 signature 变化
    const fxHost = makeFakeDeps()
    fxHost.deps.env.TAIJI_AGENT_SUBAGENT = '1'
    expect(computeEnvSignature(fxHost.deps, 'typecheck:runtime')).toBe(sigTypecheck)
    // 往返可观察：写收据后宿主键变化 → 仍 reusable
    const fxRound = makeFakeDeps()
    expect(writeSampleReceipt(fxRound).ok).toBe(true)
    fxRound.deps.env.TAIJI_PI_HOLDER_SOCKET = '/tmp/holder.sock'
    expect(checkReceipt(fxRound.deps, { gate: 'typecheck:runtime', mode: 'full' }).reusable).toBe(true)
  })

  it('inputFingerprint：缺失输入记 missing，补文件后 miss input-mismatch', () => {
    const fx = makeFakeDeps()
    // typecheck:runtime 的 tsconfig.base.json 不预置（真实仓当前即缺该文件）→ missing 参与指纹
    fx.relFiles.set('packages/runtime/tsconfig.json', '{"compilerOptions":{}}')
    fx.relFiles.set('node_modules/.modules.yaml', 'layoutVersion: 1\n')
    const missingSig = computeInputFingerprint(fx.deps, 'typecheck:runtime')
    fx.relFiles.set('tsconfig.base.json', '{"base":true}')
    const presentSig = computeInputFingerprint(fx.deps, 'typecheck:runtime')
    expect(missingSig).not.toBe(presentSig)
    // 往返：missing 状态写收据 → 补上文件 → input-mismatch（用户可观察）
    //（直调 writeReceipt 而非 writeSampleReceipt，避免 helper 重新预置被删的输入文件）
    fx.relFiles.delete('tsconfig.base.json')
    const written = writeReceipt(fx.deps, { gate: 'typecheck:runtime', mode: 'full' })
    expect(written.ok).toBe(true)
    fx.relFiles.set('tsconfig.base.json', '{"base":true}')
    const checked = checkReceipt(fx.deps, { gate: 'typecheck:runtime', mode: 'full' })
    expect(checked.reusable).toBe(false)
    expect(checked.reason).toBe('input-mismatch')
  })

  it('用法错误：未知门与非法 mode 返回结构化错误（CLI 层转 exit 2）', () => {
    const fx = makeFakeDeps()
    expect(writeReceipt(fx.deps, { gate: 'nope', mode: 'full' }).reason).toBe('unknown-gate')
    expect(checkReceipt(fx.deps, { gate: 'nope', mode: 'full' }).reason).toBe('unknown-gate')
    expect(writeReceipt(fx.deps, { gate: 'typecheck:runtime', mode: 'probe' }).reason).toBe('invalid-mode')
    expect(checkReceipt(fx.deps, { gate: 'test-growth', mode: 'full' }).reason).toBe('invalid-mode') // test-growth 只认 gate
  })
})

// ---------------------------------------------------------------------------
// 对账测试：本模块持有的清单与各 SSOT 逐项相等（漂移必红）
// ---------------------------------------------------------------------------

describe('清单对账（真仓只读）', () => {
  it('HOST_ONLY_ENV_KEYS 与登记表 test-guard/host-strip-env-keys.json 逐项相等', () => {
    const registry = JSON.parse(readFileSync(join(REPO_ROOT, 'test-guard', 'host-strip-env-keys.json'), 'utf8'))
    expect(HOST_ONLY_ENV_KEYS).toEqual(registry.keys)
  })

  it('HOST_ONLY_ENV_KEYS 与 scripts/quality-gates.mjs 源文本字面量逐项相等', () => {
    const src = readFileSync(join(REPO_ROOT, 'scripts', 'quality-gates.mjs'), 'utf8')
    const keys = extractArrayKeys(src, 'HOST_ONLY_ENV_KEYS')
    expect(keys).not.toBeNull()
    expect(HOST_ONLY_ENV_KEYS).toEqual(keys)
  })

  it('TEST_GROWTH_SHARED_INPUT_FILES 六路径都在 test-growth-gate.mjs 的 SHARED_INPUT_FILES 数组字面量里', () => {
    const src = readFileSync(join(REPO_ROOT, 'scripts', 'test-growth-gate.mjs'), 'utf8')
    const m = src.match(/const\s+SHARED_INPUT_FILES\s*=\s*\[([\s\S]*?)\]/)
    expect(m, 'SHARED_INPUT_FILES 声明被改名/删除？').not.toBeNull()
    for (const rel of TEST_GROWTH_SHARED_INPUT_FILES) {
      expect(m[1].includes(`'${rel}'`), `SHARED_INPUT_FILES 缺 ${rel}`).toBe(true)
    }
  })

  it('RECEIPT_GATE_SPECS 每门都能从真登记表解析出 env 键集（新增门漏登记必红）', () => {
    const real = JSON.parse(readFileSync(join(REPO_ROOT, 'test-guard', 'receipt-env-keys.json'), 'utf8'))
    expect(real.gates).toEqual(ENV_KEYS_FIXTURE.gates) // fixture 与 SSOT 不漂移
    const fx = makeFakeDeps()
    for (const gate of Object.keys(RECEIPT_GATE_SPECS)) {
      expect(() => computeEnvSignature(fx.deps, gate), `门 ${gate} 在 receipt-env-keys.json 无键集`).not.toThrow()
    }
  })

  it('RECEIPT_GATE_SPECS 结构自检：baseRelevant/modes/inputs/artifactGlobs 齐备且主产物绑定一致', () => {
    for (const [gate, spec] of Object.entries(RECEIPT_GATE_SPECS)) {
      expect(typeof spec.baseRelevant, `${gate}.baseRelevant`).toBe('boolean')
      expect(Array.isArray(spec.modes) && spec.modes.length > 0, `${gate}.modes 非空`).toBe(true)
      expect(Array.isArray(spec.inputs) && spec.inputs.length > 0, `${gate}.inputs 非空`).toBe(true)
      expect(Array.isArray(spec.artifactGlobs), `${gate}.artifactGlobs 是数组`).toBe(true)
      if (spec.artifactRel !== null) {
        // 主产物门必须绑定 base 相关（现行四门 coverage/metrics/pr-pre-merge 全部 base 相关）
        expect(spec.baseRelevant, `${gate} 主产物门应为 base 相关`).toBe(true)
      }
    }
  })

  it('env 键集覆盖矩阵：三门 ⊇ COLLECTION_ENV_KEYS、全门不含 HOST_ONLY_ENV_KEYS、判定相关键登记位置', () => {
    // 规格 G1-2 第 5 条①：键集按「判定相关 env」语义登记，覆盖矩阵漏登记/越界登记即红
    const registry = JSON.parse(readFileSync(join(REPO_ROOT, 'test-guard', 'receipt-env-keys.json'), 'utf8'))
    // COLLECTION_ENV_KEYS 从 test-growth-gate.mjs 源文本提取（与 SHARED_INPUT_FILES 同款源文本对账，改名单独红）
    const growthSrc = readFileSync(join(REPO_ROOT, 'scripts', 'test-growth-gate.mjs'), 'utf8')
    const collectionKeys = extractArrayKeys(growthSrc, 'COLLECTION_ENV_KEYS')
    expect(collectionKeys, 'COLLECTION_ENV_KEYS 声明被改名/删除？').not.toBeNull()
    expect(collectionKeys.length, 'COLLECTION_ENV_KEYS 非空').toBeGreaterThan(0)
    // ① 不剥离 COLLECTION_ENV_KEYS 的三门必须覆盖（漏登记 → 收据对收集行为不敏感 → 假复用）
    for (const gate of ['coverage', 'test-suite:*', 'pr-pre-merge']) {
      for (const key of collectionKeys) {
        expect(registry.gates[gate], `${gate} 缺 COLLECTION_ENV_KEYS 键 ${key}`).toContain(key)
      }
    }
    // ② test-growth 由 stripCalibrationEnv / stripCollectionEnv 无条件剥离 → 显式排除（列入仅致无效缓存失配）
    for (const key of collectionKeys) {
      expect(registry.gates['test-growth'], `test-growth 不应含 ${key}（执行前已剥离）`).not.toContain(key)
    }
    // ③ 全门不含 HOST_ONLY_ENV_KEYS（gate 执行前剥离，列入 → subagent 与主会话恒失配）
    const qgSrc = readFileSync(join(REPO_ROOT, 'scripts', 'quality-gates.mjs'), 'utf8')
    const hostKeys = extractArrayKeys(qgSrc, 'HOST_ONLY_ENV_KEYS')
    expect(hostKeys, 'HOST_ONLY_ENV_KEYS 声明被改名/删除？').not.toBeNull()
    expect(hostKeys.length, 'HOST_ONLY_ENV_KEYS 非空').toBeGreaterThan(0)
    for (const [gate, keys] of Object.entries(registry.gates)) {
      for (const key of hostKeys) {
        expect(keys, `${gate} 不应含宿主键 ${key}`).not.toContain(key)
      }
    }
    // ④ 判定相关 env 的登记位置：TAIJI_VITEST_MAX_WORKERS 只入 coverage（worker 档位只影响插桩
    //    测试线）；machineClass（伪键，CPU 棘轮机器绑定）只入 test-growth；其余门不得含（越界登记即红）
    for (const [gate, keys] of Object.entries(registry.gates)) {
      if (gate === 'coverage') {
        expect(keys, 'coverage 应含 TAIJI_VITEST_MAX_WORKERS').toContain('TAIJI_VITEST_MAX_WORKERS')
      } else {
        expect(keys, `${gate} 不应含 TAIJI_VITEST_MAX_WORKERS（判定不相关不入）`).not.toContain('TAIJI_VITEST_MAX_WORKERS')
      }
      if (gate === 'test-growth') {
        expect(keys, 'test-growth 应含 machineClass').toContain('machineClass')
      } else {
        expect(keys, `${gate} 不应含 machineClass（判定不相关不入）`).not.toContain('machineClass')
      }
    }
  })
})

// ---------------------------------------------------------------------------
// 集成组：真实 CLI 往返（mkdtemp 真 git 仓 + 真收据落盘）
// ---------------------------------------------------------------------------

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `CLI 往返（真实 git 仓 + 真实收据落盘）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
    const CLI = join(REPO_ROOT, 'scripts', 'gate-receipts.mjs')
    let dir
    let dataRoot

    const cli = (args) =>
      spawnSync(process.execPath, [CLI, ...args], {
        cwd: dir,
        encoding: 'utf8',
        // skill-data 根指到 git 仓外：收据落盘后仓仍干净（SKILL_DATA_DIR 指进仓内会把
        // untracked 收据目录变成 worktree-dirty，check 侧恒 miss）
        env: { ...process.env, SKILL_DATA_DIR: dataRoot },
      })

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'gate-receipts-'))
      dataRoot = mkdtempSync(join(tmpdir(), 'gate-receipts-data-'))
      spawnSync('git', ['init', '-q'], { cwd: dir })
      spawnSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir })
      spawnSync('git', ['config', 'user.name', 't'], { cwd: dir })
      writeFileSync(join(dir, 'README.md'), 'init\n')
      // env 键集登记表须在 commit 前就位（真实读取路径 = <root>/test-guard/…；留在仓内
      // 会让 status --porcelain 非空 → write 侧 D-dirty 拦截）
      mkdirSync(join(dir, 'test-guard'), { recursive: true })
      writeFileSync(join(dir, 'test-guard', 'receipt-env-keys.json'), readFileSync(join(REPO_ROOT, 'test-guard', 'receipt-env-keys.json'), 'utf8'))
      spawnSync('git', ['add', '-A'], { cwd: dir })
      spawnSync('git', ['commit', '-qm', 'init'], { cwd: dir })
    })

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('write 落盘 → check 立即复用（exit 0，stdout JSON 含 receipt）', () => {
      const w = cli(['write', '--gate', 'typecheck:runtime', '--mode', 'full', '--json'])
      expect(w.status, w.stderr).toBe(0)
      const parsed = JSON.parse(w.stdout)
      expect(parsed.ok).toBe(true)
      expect(existsSync(parsed.path)).toBe(true)
      const receipt = JSON.parse(readFileSync(parsed.path, 'utf8'))
      expect(receipt.gate).toBe('typecheck:runtime')
      expect(receipt.verdict).toBe('pass')
      expect(receipt.baseCommit).toBeNull()
      const c = cli(['check', '--gate', 'typecheck:runtime', '--mode', 'full', '--json'])
      expect(c.status).toBe(0)
      const verdict = JSON.parse(c.stdout)
      expect(verdict.reusable).toBe(true)
      expect(verdict.receipt.headCommit).toBe(receipt.headCommit)
    })

    it('追加 commit 后 check miss head-mismatch（exit 1，stdout JSON 含 reason）', () => {
      expect(cli(['write', '--gate', 'typecheck:runtime', '--mode', 'full', '--json']).status).toBe(0)
      writeFileSync(join(dir, 'README.md'), 'changed\n')
      spawnSync('git', ['add', '-A'], { cwd: dir })
      spawnSync('git', ['commit', '-qm', 'second'], { cwd: dir })
      const c = cli(['check', '--gate', 'typecheck:runtime', '--mode', 'full', '--json'])
      expect(c.status).toBe(1)
      const verdict = JSON.parse(c.stdout)
      expect(verdict.reusable).toBe(false)
      expect(verdict.reason).toBe('head-mismatch')
    })
  },
)
