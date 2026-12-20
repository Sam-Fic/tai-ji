import { describe, it, expect } from 'vitest'
import { runChecks } from '../check-artifact-contract.mjs'

describe('check-artifact-contract', () => {
  it('全量契约静态扫描通过', async () => {
    const failures = await runChecks()
    expect(failures).toEqual([])
  })

  it('--only injection-sites 行为探针通过', async () => {
    const failures = await runChecks({ only: 'injection-sites' })
    expect(failures).toEqual([])
  })
})
