import { constants as fsConstants } from 'node:fs'
import { open as openFile, readdir, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionRef, WorkflowRef } from '../core/family.js'
import { resolveStoreWorkflowRunsDir } from './roots.js'

// ============================================================
// workflow run 发现链路（新域 run log：`<dataDir>/ext-sessions/<sid>/workflow/runs/<runId>.jsonl`）
// ============================================================
//
// 本文件持有 workflow run 的发现与 call 提取逻辑（IO 适配层）：
// - resolveWorkflowRuns：runs 目录扫描（`<runId>.jsonl`，runId 须为 `wf-<uuid v4>`
//   白名单形态——旧 `wf2-` 格式与 `.record.jsonl` 不入发现链）；
// - extractWorkflowRunCallIds：run log 事件流 → calls（step.bound / step.settled.subagentId，
//   首见生效）——LLM 可经 sa-id 深读该成员会话；
// - isWorkflowRunLogPath：run log 路径判定；
// - workflowRunsDirOf：runs 目录推导（roots.ts 单源）；
// - readRunLogFileGuarded：常规文件前置（FIFO/socket 防挂死）。
//
// 分层约定：IO 全在 discovery/，core/workflow.ts 的 parseWorkflowRunLogStream /
// renderWorkflowOverview 是纯逻辑零 IO（喂 mock 可单测）。

/** workflow run log 文件名尾段（写侧 `<runId>.jsonl`；旧 `.record.jsonl` 按后缀天然隔离）。 */
const RUN_LOG_SUFFIX = '.jsonl'

/** 旧格式 record 流后缀（`.record.jsonl`，已退役——显式排除，不入发现链）。 */
export const RUN_RECORD_STREAM_SUFFIX = '.record.jsonl'

/** 新域 runId 形态白名单镜像（shared/core `isWorkflowRunId` 同式：`wf-<uuid v4>`）。 */
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const RUN_ID_PREFIX = 'wf-'

function isWorkflowRunId(runId: string): boolean {
  return runId.startsWith(RUN_ID_PREFIX) && UUID_V4_PATTERN.test(runId.slice(RUN_ID_PREFIX.length))
}

/** workflow run log 路径判定（新格式 `<runId>.jsonl`；旧 `.record.jsonl` 排除）。 */
export function isWorkflowRunLogPath(path: string): boolean {
  return path.endsWith(RUN_LOG_SUFFIX) && !path.endsWith(RUN_RECORD_STREAM_SUFFIX)
}

/**
 * 运行日志只读前置（镜像 core 存储层读前置契约——O_NONBLOCK open + 同 fd fstat
 * 确认常规文件再读；FIFO/socket 读会永久阻塞，ADR-0190 无看门狗）。
 * 非常规文件 / 读失败 → undefined（calls=[] 的 run 存在性兜底）。
 */
async function readRunLogFileGuarded(runLogPath: string): Promise<string | undefined> {
  let fh: FileHandle
  try {
    fh = await openFile(runLogPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
  } catch {
    return undefined
  }
  try {
    const stats = await fh.stat()
    if (!stats.isFile()) return undefined
    return await fh.readFile('utf8')
  } catch {
    return undefined
  } finally {
    await fh.close()
  }
}

/**
 * runs 目录推导（taiji 宿主布局：`<dataDir>/ext-sessions/<sid>/workflow/runs/`）。
 * 路径公式单点 = roots.ts resolveStoreWorkflowRunsDir（对拍机检锚点
 * check-artifact-dir-formula-sync.mjs 域 9 只盯 roots.ts，本文件不得手拼第二实现）。
 */
export function workflowRunsDirOf(agentDir: string, sessionId: string): string {
  return resolveStoreWorkflowRunsDir(agentDir, sessionId)
}

/**
 * run log 事件流 → calls 的成员 id（step.bound / step.settled.subagentId，首见生效——
 * 家族树只需一条入边，首条 = 首派成员；step.bound 在引擎 run 前落盘，运行中步骤已可
 * 解析，step.settled 为未落 bound 的旧流兼容兜底）。逐行宽容解析（坏行跳过）。
 */
export function extractWorkflowRunCallIds(content: string): string[] {
  const byIndex = new Map<number, string>()
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue // 坏行跳过
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    const rec = parsed as Record<string, unknown>
    if ((rec.type !== 'step.bound' && rec.type !== 'step.settled') || typeof rec.stepIndex !== 'number') continue
    const subagentId: unknown = rec.subagentId
    if (typeof subagentId !== 'string' || subagentId === '') continue
    if (!byIndex.has(rec.stepIndex)) byIndex.set(rec.stepIndex, subagentId)
  }
  return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, id]) => id)
}

/** call id（subagentId）→ SessionRef：pathToRef 命中（按 subagent 记录 id 键）取完整 ref，未命中回最小 ref（LLM 可经 subagentId 深读）。 */
function callRefOf(callId: string, pathToRef: Map<string, SessionRef>): SessionRef {
  const existing = pathToRef.get(callId)
  if (existing) return existing
  return {
    sessionId: callId,
    fileName: '',
    mtime: 0,
    sizeBytes: 0,
    cwd: '',
  }
}

/**
 * workflow runs 目录扫描（发现链唯一通道）：`<runId>.jsonl`（runId 过 `wf-<uuid v4>`
 * 白名单 + 排除 `*.record.jsonl`）逐文件读流提 calls。读失败 = calls=[]（run 存在性
 * 兜底）。目录缺席（独立 pi / 无 run 会话）= 空集。
 */
export async function resolveWorkflowRuns(runsDir: string, pathToRef: Map<string, SessionRef>): Promise<WorkflowRef[]> {
  let names: string[]
  try {
    names = await readdir(runsDir)
  } catch {
    return [] // 目录缺席（独立 pi / 无 workflow run 的会话）= 空集
  }
  const workflows: WorkflowRef[] = []
  for (const name of names.filter((n) => isWorkflowRunLogPath(n))) {
    const runId = name.slice(0, -RUN_LOG_SUFFIX.length)
    if (!isWorkflowRunId(runId)) continue
    const runLogPath = join(runsDir, name)
    const content = await readRunLogFileGuarded(runLogPath)
    const callIds = content === undefined ? [] : extractWorkflowRunCallIds(content)
    workflows.push({
      runId,
      stateFile: runLogPath,
      calls: callIds.map((id) => callRefOf(id, pathToRef)),
    })
  }
  // runId 倒序（最新 run 在前）
  workflows.sort((a, b) => b.runId.localeCompare(a.runId))
  return workflows
}
