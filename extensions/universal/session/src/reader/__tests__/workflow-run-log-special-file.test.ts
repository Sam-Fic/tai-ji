// workflow run log 发现读面 × FIFO：镜像 core 存储层读前置契约的行为锁定。
//
// 真文件系统协作测试（mkdtemp 自建自清；fs-guard 白名单 tmpdir）→ 集成池
// （TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。
//
// 覆盖（resolveWorkflowRuns 的 readRunLogFileGuarded 前置——O_NONBLOCK open +
// 同 fd fstat，镜像 subagent-core shared/regular-file.ts；本包生产依赖不引
// subagent-core，前置为本地镜像，一致性由本用例与 core 侧 FIFO 用例两头钉住）：
// - 运行日志被替换成同名 FIFO → calls=[]（run 存在性兕底，与流被清理同语义），
//   不永久阻塞（异步读面：回归形态 = readFile 在线程池挂起，vitest 超时红）；
// - 常规运行日志正常路径不受前置影响（calls 照常提取）。

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import { resolveWorkflowRuns } from '../discovery/workflows.js'

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''

const SID = '0f0e0d0c-0b0a-0908-0706-050403020100'
const RUN_ID = 'wf-17000000-0000-4000-8000-aaaaaaaaaaaa'
const MEMBER_SUBAGENT_ID = 'sa-member-1'

let dir: string
let runsDir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-reader-wf2-'))
  runsDir = join(dir, 'ext-sessions', SID, 'workflow', 'runs')
  mkdirSync(runsDir, { recursive: true })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function runLogLines(): string[] {
  return [
    {
      seq: 1, ts: 1700000000000, type: 'run.created',
      runId: RUN_ID, mainSessionId: SID, owner: { pid: 1 },
      spec: { scriptSource: '/* @pi-meta\nname: demo\n*/', args: {}, workspace: '/tmp' },
    },
    { seq: 2, ts: 1700000000001, type: 'step.settled', stepIndex: 0, attempt: 1, outcome: 'done', subagentId: MEMBER_SUBAGENT_ID },
  ]
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`workflow run log 读前置（FIFO 镜像契约）${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
  it('常规运行日志正常路径不受前置影响：calls 照常提取', async () => {
    writeFileSync(join(runsDir, `${RUN_ID}.jsonl`), runLogLines().map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')

    const workflows = await resolveWorkflowRuns(runsDir, new Map())

    expect(workflows).toHaveLength(1)
    expect(workflows[0]?.runId).toBe(RUN_ID)
    expect(workflows[0]?.calls).toHaveLength(1)
    expect(workflows[0]?.calls[0]?.sessionId).toBe(MEMBER_SUBAGENT_ID)
  })

  it('运行日志被替换成 FIFO → calls=[]（run 存在性兕底），不永久阻塞', async () => {
    const fifoPath = join(runsDir, `${RUN_ID}.jsonl`)
    execFileSync('mkfifo', [fifoPath])

    const workflows = await resolveWorkflowRuns(runsDir, new Map())

    expect(workflows).toHaveLength(1)
    expect(workflows[0]?.runId).toBe(RUN_ID)
    expect(workflows[0]?.calls).toEqual([])
  })
})
