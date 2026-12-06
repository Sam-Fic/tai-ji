import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assert, readJson, runJudge } from './probe-lib.mjs'

// B-C2 补充：历史端契约树缺失（早于 compat 实践的 release）必须跳过披露而非硬失败；
// TO 侧树齐备的条目仍现算。夹具 missing-tree 模式 = v0.13.6 的 commit 无契约树。
const root = await mkdtemp(join(tmpdir(), 'compat-skip-'))
try {
  const fixture = new URL('./chain-fixture-setup.mjs', import.meta.url)
  const setup = spawnSync(process.execPath, [fixture.pathname, root, 'missing-tree'], { encoding: 'utf8' })
  assert(setup.status === 0, setup.stderr)
  const path = join(root, 'releases-missing-tree/v0.14.1/manifest.json')
  const result = runJudge(['manifest', '--manifest', path, '--to', 'v0.14.1', '--json'], root)
  assert(result.code === 0, result.stdout + result.stderr)
  const document = await readJson(path)
  const skipped = document.compat.entries.filter((entry) => entry.skipped === true)
  const computed = document.compat.entries.filter((entry) => entry.skipped === undefined)
  // from=v0.13.0（链上含无树 tag）与 from=v0.13.6（自身无树）→ 跳过披露；
  // from=v0.14.0（两端树齐备）→ 现算出结论。
  assert(skipped.length === 2, `expected two skipped entries, got ${skipped.length}`)
  assert(computed.length === 1 && computed[0].fromVersion === '0.14.0', `expected one computed entry from v0.14.0, got ${JSON.stringify(computed)}`)
  for (const entry of skipped) {
    assert(typeof entry.skippedReason === 'string' && entry.skippedReason.startsWith('chain.link-tree-missing:'), `missing skip reason: ${JSON.stringify(entry)}`)
    assert(entry.decision === undefined && entry.faces === undefined, 'skipped entry must not carry verdict fields')
  }
  assert(computed[0].decision !== undefined && Array.isArray(computed[0].chain), 'computed entry must carry verdict fields')
  const status = JSON.parse(result.stdout)
  assert(status.status === 'manifest-written' && status.entries === 3 && status.skipped === 2, `unexpected status: ${result.stdout}`)
  console.log('manifest-missing-tree: pass')
} finally {
  await rm(root, { recursive: true, force: true })
}
