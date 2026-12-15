// workflow journal 特殊文件读面前置（runtime 三读面 × FIFO）——真文件系统 + 真子进程
// 协作测试（FIFO 用例必须子进程：阻塞读的挂死无法被 vitest 超时中断，会把整个
// worker 挂住）→ 集成池（TAIJI_TEST_INTEGRATION=1 真跑；mkdtemp 闭包登记
// test-guard/integration-fs-pool.json）。
//
// 覆盖三处 journal 读面的挂死收口与行为语义（journal 路径被替换成同名 FIFO）：
// - WorkflowRunEventsReader.readRunEvents / readDag（journal 原文只读入口
//   readJournalText 前置）→ 结构化 record_not_found（message 含 FIFO 事实）；
// - createModelOverrideQuery().getRunOverride（尾窗口读 openRegularFileSync 前置）
//   → undefined（无覆盖缺省）；
// - createSubagentModelSwitchGateway().resolveSessionId（头窗口读前置）→ 无锚回落
//   目录存在性（既有语义保留，只是不再挂死）。
// journal 落点 = global-setup 固定的 TAIJI_AGENT_DATA_DIR tmp 树（读面白名单放行域）。

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getSessionStoreDir } from '@taiji/shared/paths'

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''

const SID = '0f0e0d0c-0b0a-0908-0706-050403020100'
const RUN_ID = 'wf2-1700000000000-aaaaaaaaaaaa'

let scratchDir: string
let journalPath: string

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'wf2-special-file-'))
  const runsDir = join(getSessionStoreDir(), SID, 'workflow', 'runs')
  mkdirSync(runsDir, { recursive: true })
  journalPath = join(runsDir, `${RUN_ID}.jsonl`)
  execFileSync('mkfifo', [journalPath])
})

afterEach(() => {
  rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  rmSync(join(getSessionStoreDir(), SID), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/**
 * 子进程探针：在隔离子进程里驱动三处 runtime 读面（tsx 全量变换加载 runtime 源——
 * runtime 源含参数属性等 strip-only 不支持的语法，不能走裸 Node strip-types；tsx
 * 同时原生解析 .js → .ts 相对 import，无需额外 resolve hook）。返回码 0 = 全部读
 * 面正常返回（stdout 携带结果 JSON），null = 20s 超时被杀（挂死回归信号）。
 */
function probeReadSurfacesInChild(): { status: number | null; stdout: string; stderr: string } {
  const childPath = join(scratchDir, 'probe.mts')
  const body = [
    `const readerMod = await import(${JSON.stringify(import.meta.resolve('../workflow-run-events-reader.ts'))});`,
    `const moqMod = await import(${JSON.stringify(import.meta.resolve('../model-override-query.ts'))});`,
    `const gwMod = await import(${JSON.stringify(import.meta.resolve('../../../infra/subagent-model-gateway.ts'))});`,
    'const journalPath = process.argv[2];',
    'const sid = process.argv[3];',
    'const runId = process.argv[4];',
    'const out = {};',
    'const reader = new readerMod.WorkflowRunEventsReader();',
    'const reply = reader.readRunEvents(sid, runId, journalPath);',
    "out.readRunEvents = 'code' in reply ? reply.code : 'ok';",
    'out.readRunEventsMessage = reply.message ?? "";',
    'const dag = reader.readDag(sid, runId, journalPath);',
    "out.readDag = 'code' in dag ? dag.code : 'ok';",
    'const query = moqMod.createModelOverrideQuery({});',
    'const override = query.getRunOverride(sid, runId);',
    "out.getRunOverride = override === undefined ? 'undefined' : JSON.stringify(override);",
    'const sessions = [{ id: sid, filePath: "/x/" + sid + ".jsonl", cwd: "/x", timestamp: "t", name: null, lastModified: 0, size: 0, outcome: null }];',
    'const gw = gwMod.createSubagentModelSwitchGateway({ scanSessions: () => sessions, dataDir: undefined, getClient: () => undefined });',
    'out.resolveSessionId = gw.resolveSessionId({ runId }) ?? "none";',
    'console.log("RESULT " + JSON.stringify(out));',
    '',
  ].join('\n')
  writeFileSync(childPath, body, 'utf8')
  const tsxCli = fileURLToPath(import.meta.resolve('tsx/cli'))
  const child = spawnSync(process.execPath, [tsxCli, childPath, journalPath, SID, RUN_ID], { encoding: 'utf8', timeout: 20_000 })
  if (child.status !== 0) {
    console.error(`[probe] child status=${child.status} stdout=${child.stdout ?? ''} stderr=${child.stderr ?? ''}`)
  }
  return { status: child.status, stdout: child.stdout ?? '', stderr: child.stderr ?? '' }
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`journal 读面 × FIFO：不挂死，语义归位${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
  it('journal 被替换成 FIFO：readRunEvents/readDag → record_not_found；getRunOverride → undefined；resolveSessionId 回落目录存在性', () => {
    const child = probeReadSurfacesInChild()
    expect(child.status).toBe(0)
    const payload = JSON.parse(child.stdout.replace(/^RESULT /, '')) as {
      readRunEvents: string
      readRunEventsMessage: string
      readDag: string
      getRunOverride: string
      resolveSessionId: string
    }
    expect(payload.readRunEvents).toBe('record_not_found')
    // message 携带前置事实（非常规文件），不是静默 not-found
    expect(payload.readRunEventsMessage).toContain('not a regular file (FIFO)')
    expect(payload.readDag).toBe('record_not_found')
    expect(payload.getRunOverride).toBe('undefined')
    // 网关归属锚缺失 → 回落目录存在性（journal 在场即命中本会话）
    expect(payload.resolveSessionId).toBe(SID)
  })
})
