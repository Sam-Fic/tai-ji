// B23：登记完整性（轻量只读，acceptance.md B23 行）。
// e2e-map 结构校验绿（spawnSync scripts/validate-e2e-map.mjs exit 0）；TIERS 规则按
// acceptance 探针约定拆三层：轻量回归锚 L1（on-diff / serial=false / ci.runnable=true，
// ubuntu CI 真跑）、真机 pi 探针 L2 与 UI 剧本 L2.5（on-diff / serial=true /
// ci.runnable=false + 非空 skipReason，真机族禁入 CI 红线）；scope 覆盖
// scripts/model-tiers-probe/** 与 e2e/model-tiers/**；每个磁盘探针资产按 asset→rule
// 映射归属唯一 TIERS 规则，归属规则的 layer 与资产登记层逐条对账；assets 与磁盘双向
// 对账 + 无幽灵 + 无探针目录外实现文件混入。
// 预期 contains：RESULT fail=0 / RULE_SCOPES=ok / LAYER_SHAPES=ok / ASSETS_PRESENT=ok
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Probe, repoRoot } from './harness.mjs'

const probe = new Probe()

const ASSET_KINDS = ['spec', 'script', 'probe', 'harness']

// asset → 归属层（acceptance 探针约定：真机 pi 探针 L2 / UI 剧本 L2.5 / 轻量探针 L1）。
// 每个磁盘文件显式登记归属层，资产落在错误层的 rule 上即红（登记漂移防线）。
const LAYER_BY_ASSET = {
  // L1 轻量回归锚（进程内驱动 / 静态扫描，ubuntu CI 真跑）
  'scripts/model-tiers-probe/b4-thinking-precedence.ts': 'L1',
  'scripts/model-tiers-probe/b7-validate-reject.ts': 'L1',
  'scripts/model-tiers-probe/b16-delete-session.ts': 'L1',
  'scripts/model-tiers-probe/b18-corrupt-reply.ts': 'L1',
  'scripts/model-tiers-probe/b20-static-scan.mjs': 'L1',
  'scripts/model-tiers-probe/b22-snapshot-fallback.ts': 'L1',
  'scripts/model-tiers-probe/b23-e2e-map-registered.mjs': 'L1',
  // L2 真机 pi 探针（真实 pi 进程 + mock LLM）
  'scripts/model-tiers-probe/harness.mjs': 'L2',
  'scripts/model-tiers-probe/t1-global-tiers-injection.mjs': 'L2',
  'scripts/model-tiers-probe/t2-dispatch-expansion.mjs': 'L2',
  'scripts/model-tiers-probe/t3-session-override.mjs': 'L2',
  'scripts/model-tiers-probe/t4-run-snapshot.mjs': 'L2',
  'scripts/model-tiers-probe/b1-workflow-entry.mjs': 'L2',
  'scripts/model-tiers-probe/b2-set-model-entry.mjs': 'L2',
  'scripts/model-tiers-probe/b3-managed-session-entry.mjs': 'L2',
  'scripts/model-tiers-probe/b5-tier-not-found.mjs': 'L2',
  'scripts/model-tiers-probe/b6-tier-target-invalid.mjs': 'L2',
  'scripts/model-tiers-probe/b8-empty-table.mjs': 'L2',
  'scripts/model-tiers-probe/b9-corrupt-table.mjs': 'L2',
  'scripts/model-tiers-probe/b19-child-no-dispatch.mjs': 'L2',
  'scripts/model-tiers-probe/b21-managed-tier-not-found.mjs': 'L2',
  // L2.5 UI 剧本薄壳（真实 Electron dev 实例 + verify-taiji）
  'e2e/model-tiers/b10-composer-popover.mjs': 'L2.5',
  'e2e/model-tiers/b11-inline-pickers.mjs': 'L2.5',
  'e2e/model-tiers/b12-reset-override.mjs': 'L2.5',
  'e2e/model-tiers/b13-settings-section.mjs': 'L2.5',
  'e2e/model-tiers/b14-multi-view-sync.mjs': 'L2.5',
  'e2e/model-tiers/b15-narrow-density.mjs': 'L2.5',
  'e2e/model-tiers/b17-missing-model.mjs': 'L2.5',
}

function listDir(dir, exts) {
  return readdirSync(join(repoRoot(), dir))
    .filter((f) => exts.some((e) => f.endsWith(e)))
    .map((f) => `${dir}/${f}`)
    .sort()
}

// 1) 结构校验绿
function checkMapValidate(root) {
  const v = spawnSync(process.execPath, ['scripts/validate-e2e-map.mjs'], { cwd: root, encoding: 'utf8' })
  probe.assert('E2E_MAP_VALIDATE', v.status === 0, `validateExit=${v.status}`, )
  if (v.status !== 0) console.log(v.stdout, v.stderr)
}

// 2) TIERS 规则族按层拆分（三条：01=L2 真机 pi 探针 / 02=L1 轻量回归锚 / 03=L2.5 UI 剧本）
function loadTiersRules(root) {
  const map = JSON.parse(readFileSync(join(root, 'docs/testing/e2e-map.json'), 'utf8'))
  const tiersRules = map.rules.filter((r) => r.id.startsWith('E2E-TIERS'))
  probe.assert('RULE_FOUND', tiersRules.length >= 1, `tiersRules=${tiersRules.map((r) => r.id).join(',')}`)

  const expectedIds = ['E2E-TIERS-01', 'E2E-TIERS-02', 'E2E-TIERS-03']
  const gotIds = tiersRules.map((r) => r.id)
  probe.assert(
    'RULE_IDS',
    expectedIds.every((id) => gotIds.includes(id)),
    `expected=${expectedIds.join(',')} got=${gotIds.join(',')}`,
  )
  return tiersRules
}

// 3) scope 覆盖：探针目录与 UI 剧本目录各被 ≥1 条 TIERS 规则的 scope 通配覆盖
function checkRuleScopes(tiersRules) {
  const probeDirCovered = tiersRules.some((r) => r.scope.includes('scripts/model-tiers-probe/**'))
  const shellDirCovered = tiersRules.some((r) => r.scope.includes('e2e/model-tiers/**'))
  probe.assert('RULE_SCOPES', probeDirCovered && shellDirCovered, 'RULE_SCOPES=ok (probe dir + e2e dir globs present)')
}

// 单条规则的登记层形态：L1 = on-diff/serial=false/ci.runnable=true（无 skipReason，CI 真跑）；
// L2/L2.5 = on-diff/serial=true/ci.runnable=false + 非空 skipReason（真机禁入 CI 红线）。
// 返回 null（形态合规）或 failure 描述串。
function ruleShapeFailure(r) {
  if (r.layer === 'L1') return l1ShapeFailure(r)
  if (r.layer === 'L2' || r.layer === 'L2.5') return remoteShapeFailure(r)
  return `${r.id}: layer 非法 "${r.layer}"（TIERS 族只登记 L1/L2/L2.5）`
}

function l1ShapeFailure(r) {
  const ciRunnable = r.ci !== undefined && r.ci?.runnable === true && r.ci?.skipReason === undefined
  if (r.trigger === 'on-diff' && r.serial === false && ciRunnable) return null
  return `${r.id}: L1 应为 on-diff/serial=false/ci.runnable=true，got trigger=${r.trigger} serial=${r.serial} ci=${JSON.stringify(r.ci)}`
}

function remoteShapeFailure(r) {
  const ciOff = r.ci?.runnable === false && typeof r.ci?.skipReason === 'string' && r.ci.skipReason.length > 0
  if (r.trigger === 'on-diff' && r.serial === true && ciOff) return null
  return `${r.id}: ${r.layer} 应为 on-diff/serial=true/ci.runnable=false+skipReason，got trigger=${r.trigger} serial=${r.serial} ci=${JSON.stringify(r.ci)}`
}

// 4) 按层断言 rule 形态
function checkLayerShapes(tiersRules) {
  const shapeFailures = tiersRules.map(ruleShapeFailure).filter((f) => f !== null)
  probe.assert(
    'LAYER_SHAPES',
    shapeFailures.length === 0,
    shapeFailures.length === 0
      ? `LAYER_SHAPES=ok (${tiersRules.map((r) => `${r.id}:${r.layer}/ci:${r.ci?.runnable === false ? 'off' : 'on'}`).join(', ')})`
      : shapeFailures.join(' | '),
  )
}

// 5) assets ↔ 磁盘双向对账（跨全部 TIERS 规则）：无缺失 + 无幽灵/坏 kind + 登记里
//    不得有探针目录外的实现文件混入（scope 与 assets 面一致）
function checkAssetsBidirectional(root, tiersRules, diskAll) {
  const tierAssets = tiersRules.flatMap((r) => r.assets)
  const assetRefs = new Set(tierAssets.map((a) => a.ref))

  const missingFromMap = diskAll.filter((f) => !assetRefs.has(f))
  probe.assert(
    'ASSETS_PRESENT',
    missingFromMap.length === 0,
    `ASSETS_PRESENT=ok coverage=${diskAll.length - missingFromMap.length}/${diskAll.length}` + (missingFromMap.length ? ` missing=${missingFromMap.join(',')}` : ''),
  )

  const ghosts = tierAssets.filter((a) => !ASSET_KINDS.includes(a.kind) || !existsSync(join(root, a.ref)))
  probe.assert(
    'ASSETS_NO_GHOST',
    ghosts.length === 0,
    `ghostOrBadKind=${ghosts.length}` + (ghosts.length ? ` ${ghosts.map((a) => a.ref).join(',')}` : ''),
  )

  const foreign = tierAssets.filter((a) => !a.ref.startsWith('scripts/model-tiers-probe/') && !a.ref.startsWith('e2e/model-tiers/'))
  probe.assert('ASSETS_SCOPE_ALIGNED', foreign.length === 0, `foreignRefs=${foreign.length}`)
}

// 6) asset→rule 映射逐层对账：每个磁盘资产归属唯一 TIERS 规则，归属规则层 = 资产登记层
function checkAssetLayerMap(tiersRules, diskAll) {
  const ownersByAsset = new Map()
  for (const r of tiersRules) {
    for (const a of r.assets) {
      if (!ownersByAsset.has(a.ref)) ownersByAsset.set(a.ref, [])
      ownersByAsset.get(a.ref).push(r)
    }
  }
  const ownerFailures = []
  for (const f of diskAll) {
    const owners = ownersByAsset.get(f) ?? []
    if (owners.length !== 1) {
      ownerFailures.push(`${f}: 应归属唯一 TIERS 规则，got ${owners.length} 个（${owners.map((r) => r.id).join(',')}）`)
      continue
    }
    const expectedLayer = LAYER_BY_ASSET[f]
    if (expectedLayer && owners[0].layer !== expectedLayer) {
      ownerFailures.push(`${f}: 登记层 ${expectedLayer}，实归属 ${owners[0].id}(${owners[0].layer})`)
    }
  }
  probe.assert(
    'ASSET_LAYER_MAP',
    ownerFailures.length === 0,
    ownerFailures.length === 0 ? `ASSET_LAYER_MAP=ok assets=${diskAll.length}` : ownerFailures.join(' | '),
  )
}

function main() {
  const root = repoRoot()

  checkMapValidate(root)
  const tiersRules = loadTiersRules(root)
  checkRuleScopes(tiersRules)
  checkLayerShapes(tiersRules)

  const diskProbes = listDir('scripts/model-tiers-probe', ['.mjs', '.ts'])
  const diskShells = listDir('e2e/model-tiers', ['.mjs'])
  const diskAll = [...diskProbes, ...diskShells]

  checkAssetsBidirectional(root, tiersRules, diskAll)
  checkAssetLayerMap(tiersRules, diskAll)

  process.exit(probe.finish())
}

main()
