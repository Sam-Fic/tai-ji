import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TASK_PI_SPAWN_ENTRY_REL,
  TASK_PI_SPAWN_CONSUMER_REL,
  checkTaskPiSpawnSingleEntry,
} from '../check-subagent-core-closure.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'check-subagent-core-closure.mjs')

function baselineFiles() {
  return [
    {
      path: TASK_PI_SPAWN_ENTRY_REL,
      content: [
        'import { spawn as nodeSpawn } from "node:child_process";',
        'import type { ChildProcess } from "node:child_process";',
        'export function spawn(opts: { command: string }): ChildProcess {',
        '  return nodeSpawn(opts.command, []);',
        '}',
      ].join('\n'),
    },
    {
      path: TASK_PI_SPAWN_CONSUMER_REL,
      content: [
        'import { spawn } from "../process/spawn.ts";',
        'export function run() { return spawn({ command: "pi" }); }',
      ].join('\n'),
    },
    {
      path: 'execution/pi/runner/spawn-args.ts',
      content: 'import { execFile } from "node:child_process";\nexport { execFile };',
    },
  ]
}

describe('check-subagent-core-closure · task pi spawn 单入口守卫', () => {
  it('基线（唯一入口包装 spawn + runner 消费 + 白名单 git/ps 探测）→ 合规零违规', () => {
    expect(checkTaskPiSpawnSingleEntry(baselineFiles())).toEqual([])
  })

  it('散落 value-import { spawn } 或别名 import { spawn as cpSpawn } → 判红指名文件与唯一入口', () => {
    const files = baselineFiles()
    files.push({
      path: 'execution/pi/runner/sneaky-runner.ts',
      content: 'import { spawn as cpSpawn } from "node:child_process";\nexport const s = cpSpawn;',
    })
    const violations = checkTaskPiSpawnSingleEntry(files)
    expect(violations.some((v) => v.includes('execution/pi/runner/sneaky-runner.ts') && v.includes(TASK_PI_SPAWN_ENTRY_REL))).toBe(true)
  })

  it('namespace/default import child_process 与动态 import/require → 判红', () => {
    const ns = baselineFiles()
    ns.push({ path: 'execution/pi/runner/ns.ts', content: 'import * as cp from "node:child_process";\nexport const x = cp;' })
    expect(checkTaskPiSpawnSingleEntry(ns).some((v) => v.includes('namespace/default') && v.includes('ns.ts'))).toBe(true)

    const dyn = baselineFiles()
    dyn.push({ path: 'execution/pi/runner/dyn.ts', content: 'const cp = await import("child_process");\nexport const x = cp;' })
    expect(checkTaskPiSpawnSingleEntry(dyn).some((v) => v.includes('动态 import/require') && v.includes('dyn.ts'))).toBe(true)
  })

  it('白名单文件超符号（spawn-args.ts 加 spawn）→ 判红', () => {
    const files = baselineFiles()
    files[2].content = 'import { execFile, spawn } from "node:child_process";\nexport { execFile, spawn };'
    const violations = checkTaskPiSpawnSingleEntry(files)
    expect(violations.some((v) => v.includes('spawn-args.ts') && v.includes(TASK_PI_SPAWN_ENTRY_REL))).toBe(true)
  })

  it('纯类型 import child_process 与测试文件里的 spawn 不误报；但入口丢失 / runner 不消费入口 / vacuous → 判红', () => {
    const files = baselineFiles()
    files.push({
      path: 'execution/pi/runner/type-only.ts',
      content: 'import type { ChildProcess } from "node:child_process";\nexport type X = ChildProcess;',
    })
    files.push({
      path: 'execution/pi/runner/__tests__/x.test.ts',
      content: 'import { spawn } from "node:child_process";\nexport const x = spawn;',
    })
    expect(checkTaskPiSpawnSingleEntry(files)).toEqual([])

    const noEntry = baselineFiles().filter((f) => f.path !== TASK_PI_SPAWN_ENTRY_REL)
    expect(checkTaskPiSpawnSingleEntry(noEntry).some((v) => v.includes('找不到 task pi 唯一 spawn 入口'))).toBe(true)

    const bypassRunner = baselineFiles()
    bypassRunner[1].content = 'export function run() { return 1; }'
    expect(checkTaskPiSpawnSingleEntry(bypassRunner).some((v) => v.includes('vacuous'))).toBe(true)
    expect(checkTaskPiSpawnSingleEntry(bypassRunner).some((v) => v.includes(TASK_PI_SPAWN_CONSUMER_REL))).toBe(true)
  })

  it('仓库真实基线直跑 exit 0，且 --self-test 三探针注入-转红-移除-复绿 exit 0', () => {
    const direct = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf-8' })
    expect(direct.status, direct.stderr).toBe(0)
    expect(direct.stdout).toContain('task pi spawn 单入口断言通过')

    const selfTest = spawnSync(process.execPath, [SCRIPT, '--self-test'], { encoding: 'utf-8' })
    expect(selfTest.status, selfTest.stderr).toBe(0)
    expect(selfTest.stdout).toContain('task pi spawn 单入口')
  })
})
