import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { INTEGRATION_TESTS_ENABLED } from '../../test-guard/integration-gate.ts'

const SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'check-vitest-guard.mjs')

const tmpRoots = []
afterAll(() => {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)('check-vitest-guard 自定义 vitest*.config 扫描（集成门控：mkdtemp fixture）', () => {
  function makeFixture() {
    const root = mkdtempSync(join(tmpdir(), 'check-vitest-guard-it-'))
    tmpRoots.push(root)
    const pkgDir = join(root, 'packages', 'demo')
    mkdirSync(join(pkgDir, 'src', '__tests__'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'demo' }))
    writeFileSync(join(pkgDir, 'src', 'foo.test.ts'), 'export {}\n')
    writeFileSync(join(root, 'vitest.config.ts'), 'export default taijiTestConfig({})\n')
    writeFileSync(join(pkgDir, 'vitest.config.ts'), 'export default taijiTestConfig({})\n')
    return { root, pkgDir }
  }

  function runGuard(root) {
    return spawnSync(process.execPath, [SCRIPT_PATH, root], { encoding: 'utf-8' })
  }

  it('包根存在未挂 taijiTestConfig 的 vitest.bun.config.ts / vitest.unit.config.mts 时检查报错，挂上后通过；子目录假 config 不误收', () => {
    const { root, pkgDir } = makeFixture()

    // 子目录里的 fixture 假 config 不在包根一层扫描范围，挂上与否不影响结果
    writeFileSync(join(pkgDir, 'src', '__tests__', 'vitest.fake.config.ts'), 'export default {}\n')

    writeFileSync(join(pkgDir, 'vitest.bun.config.ts'), 'export default {}\n')
    const badBun = runGuard(root)
    expect(badBun.status).toBe(1)
    expect(badBun.stderr).toContain('vitest.bun.config.ts')
    expect(badBun.stderr).toContain('taijiTestConfig')

    writeFileSync(join(pkgDir, 'vitest.bun.config.ts'), 'export default taijiTestConfig({})\n')
    writeFileSync(join(pkgDir, 'vitest.unit.config.mts'), 'export default {}\n')
    const badMts = runGuard(root)
    expect(badMts.status).toBe(1)
    expect(badMts.stderr).toContain('vitest.unit.config.mts')

    writeFileSync(join(pkgDir, 'vitest.unit.config.mts'), 'export default taijiTestConfig({})\n')
    const clean = runGuard(root)
    expect(clean.status, clean.stderr || clean.stdout).toBe(0)
  })
})
