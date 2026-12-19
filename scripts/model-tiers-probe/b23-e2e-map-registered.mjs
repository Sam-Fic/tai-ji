// B23：登记完整性（轻量只读，acceptance.md B23 行）。
// e2e-map 结构校验绿（spawnSync scripts/validate-e2e-map.mjs exit 0）；E2E-TIERS
// 规则 scope 含 scripts/model-tiers-probe/** 与 e2e/model-tiers/**；layer / trigger /
// serial 取值合法；ci.runnable=false + 非空 skipReason（真机族禁入 CI 红线）；
// assets 与磁盘双向对账：scripts/model-tiers-probe/*.{mjs,ts} + e2e/model-tiers/*.mjs
// 每个文件都被登记（kind 合法、ref 存在），登记项无幽灵。
// 预期 contains：RESULT fail=0 / RULE_SCOPES=ok / ASSETS_PRESENT=ok
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Probe, repoRoot } from './harness.mjs'

const probe = new Probe()

const LAYERS = ['L1', 'L2', 'L2.5', 'L3']
const TRIGGERS = ['on-diff', 'always', 'on-release', 'on-pi-bump']
const ASSET_KINDS = ['spec', 'script', 'probe', 'harness']

function listDir(dir, exts) {
  return readdirSync(join(repoRoot(), dir))
    .filter((f) => exts.some((e) => f.endsWith(e)))
    .map((f) => `${dir}/${f}`)
    .sort()
}

function main() {
  const root = repoRoot()

  // 1) 结构校验绿
  const v = spawnSync(process.execPath, ['scripts/validate-e2e-map.mjs'], { cwd: root, encoding: 'utf8' })
  probe.assert('E2E_MAP_VALIDATE', v.status === 0, `validateExit=${v.status}`, )
  if (v.status !== 0) console.log(v.stdout, v.stderr)

  // 2) TIERS 规则与 scope
  const map = JSON.parse(readFileSync(join(root, 'docs/testing/e2e-map.json'), 'utf8'))
  const tiersRules = map.rules.filter((r) => r.id.startsWith('E2E-TIERS'))
  probe.assert('RULE_FOUND', tiersRules.length >= 1, `tiersRules=${tiersRules.map((r) => r.id).join(',')}`)

  const scopeOk = tiersRules.every(
    (r) => r.scope.includes('scripts/model-tiers-probe/**') && r.scope.includes('e2e/model-tiers/**'),
  )
  probe.assert('RULE_SCOPES', scopeOk, 'RULE_SCOPES=ok (probe dir + e2e dir globs present)')

  // 3) layer / trigger / serial 合法
  const ltsOk = tiersRules.every(
    (r) => LAYERS.includes(r.layer) && TRIGGERS.includes(r.trigger) && typeof r.serial === 'boolean',
  )
  probe.assert('LAYER_TRIGGER_SERIAL', ltsOk, `layer=${tiersRules.map((r) => r.layer).join(',')} trigger=${tiersRules.map((r) => r.trigger).join(',')} serial=${tiersRules.map((r) => r.serial).join(',')}`)

  // 4) 真机族禁入 CI：runnable=false 必须带非空 skipReason
  const ciOk = tiersRules.every((r) => r.ci?.runnable === false && typeof r.ci?.skipReason === 'string' && r.ci.skipReason.length > 0)
  probe.assert('CI_GATE', ciOk, 'CI_GATE=ok (runnable=false + skipReason non-empty)')

  // 5) assets ↔ 磁盘双向对账
  const diskProbes = listDir('scripts/model-tiers-probe', ['.mjs', '.ts'])
  const diskShells = listDir('e2e/model-tiers', ['.mjs'])
  const diskAll = [...diskProbes, ...diskShells]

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

  // 反向：登记里不得有探针目录外的实现文件混入（scope 与 assets 面一致）
  const foreign = tierAssets.filter((a) => !a.ref.startsWith('scripts/model-tiers-probe/') && !a.ref.startsWith('e2e/model-tiers/'))
  probe.assert('ASSETS_SCOPE_ALIGNED', foreign.length === 0, `foreignRefs=${foreign.length}`)

  process.exit(probe.finish())
}

main()
