/**
 * BATCH-CR chat 轮 revive（pi-workflow-run-resource-model D3 验收 A5，场景 V5；
 * 设计 G1 闲置零进程 + G8 续聊与进程生死解耦）。
 *
 * 场景（chat 域，与 workflow 域 batch-window-lifecycle 对称）：GUI 定向通道
 * session.subagentAction（runtime 短路 /subagents 命令直达扩展，不经 LLM）——
 *  1. start 派一个 chat subagent（成员任务带 bash sleep）→ 轮完成子代理转 idle；
 *  2. A5/V5 断言①：idle 后 pi task 子进程退出（ps 计数回落基线——chat 轮 idle 收尾链
 *     finalizeRoundToIdle 追加的窗口 dispose，u3 接线）；
 *  3. message（@ chip 同通道）发续聊 → 断言②：新 pi task 子进程 respawn ≤5s（「revive 到首个
 *     run 事件 ≤5s」的进程侧判据——respawn+握手完成；事件侧时延记 diag 不硬断言）；
 *  4. 断言③：续写轮完成（status running→idle、turns 增至 2）；断言④：历史完整
 *     （sessionFile 同一路径且含两轮任务文本——冷续写读同一 session 文件）。
 *
 * agent 定义播种：agentDir/agents/wl-chat-worker.md（resource-discovery user 级源）。
 * 执行侧约定同本域真机 spec 惯例（双凭证门 skip、空载串行、失败
 * writeDiag 归因禁盲重试）。
 */
import { test, expect } from '@playwright/test'
import {
  launchRealApp,
  wsRoundTrip,
  readRuntimeLogs,
  readPiLogs,
  type WsFrame,
} from './fixtures/launch-app-real'
import {
  applyRealTrackGate,
  cleanupRealTrackApp,
  piTaskProcessSnapshot,
  openMainListenWs,
  SAMPLE_PROJECT,
  seedRealCredentials,
  testInfoDiag,
  tmpDiag,
  waitRealAppReady,
} from './fixtures/batch-real-helpers'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const WORKER_SLUG = 'wl-chat-worker'

const FIRST_TASK = '[WL-CHAT-7777] First run `sleep 15` using the bash tool, wait for it to finish, then reply with a one-word summary.'
const REVIVE_TEXT = '[WL-CHAT-7778] Summarize your previous round in one word (no tools needed).'

const PROC_TIMEOUT_MS = 120_000
const ROUND_TIMEOUT_MS = 300_000
const MAIN_TURN_TIMEOUT_MS = 180_000
/** revive 到新 pi task 子进程的可感知判据（设计 V5「revive 到首个 run 事件 ≤5s」的进程侧
 *  近似——respawn + 握手是链路最深一环；事件侧时延落 diag）。 */
const REVIVE_SPAWN_BUDGET_MS = 5_000
const ORPHAN_GRACE_MS = 60_000

const WORKER_AGENT_MD = `---
name: ${WORKER_SLUG}
description: D3 A5 chat revive acceptance worker (e2e seeded)
---

You are a deterministic test worker. Follow the task text literally, using the bash tool when it says so.
`

// ── 凭证门与播种 / 诊断 helpers（共享实现 = fixtures/batch-real-helpers.ts；
//    本文件只留 tag 绑定、chat 特有的 worker agent 播种与泛型 waitUntil） ──────────

// 载荷分类契约（ADR-0063 I2 / C-data-10 对话数据禁入 $TMPDIR）：writeDiag（/tmp）只收
// 帧型/日志尾/进程清单等非对话数据载荷；含对话数据的载荷（session 正文尾、task 字段的
// 列表视图）一律走 writeBodyDiag（testInfo.outputPath 托管产物位）。
const writeDiag = tmpDiag('batch-cr')
const writeBodyDiag = testInfoDiag('batch-cr')

function seedDataDir(dataDir: string): void {
  seedRealCredentials(dataDir, 'batch-cr', {
    // chat subagent 定义播种（resource-discovery user 级源 <agentDir>/agents/）
    extraSeed: (dst) => {
      fs.mkdirSync(path.join(dst, 'agents'), { recursive: true })
      fs.writeFileSync(path.join(dst, 'agents', `${WORKER_SLUG}.md`), WORKER_AGENT_MD)
    },
  })
}

/** 诊断采集：pi task 子进程命令行现场——子进程 spawn 参数（session-dir/agent-dir/model）
 *  配置错误是「派发受理但子会话零响应」的首查面，仅 pid 无法判别。 */
function taskPidsDetail(): { pid: number; cmd: string }[] {
  return [...taskPids()].map((pid) => {
    try {
      return { pid, cmd: execSync(`ps -o command= -p ${pid}`, { encoding: 'utf8' }).trim() }
    } catch {
      return { pid, cmd: '(exited)' }
    }
  })
}

/** 诊断采集：数据目录两层文件树（含大小）——子会话 JSONL 是否被创建/有无增长，
 *  区分「子进程没起来」「起来了但模型零输出」两种失败形态。 */
function dirTree(root: string, depth: number): string[] {
  const out: string[] = []
  const walk = (dir: string, level: number): void => {
    if (level > depth) return
    let items: fs.Dirent[]
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const it of items) {
      const p = path.join(dir, it.name)
      if (it.isDirectory()) {
        out.push(`${p}/`)
        walk(p, level + 1)
      } else {
        let size = ''
        try {
          size = ` (${fs.statSync(p).size}B)`
        } catch {
          // 文件在列目录与 stat 之间被删——大小缺省不影响树形判读
        }
        out.push(`${p}${size}`)
      }
    }
  }
  walk(root, 0)
  return out
}

/** 轮询等待器契约：poll 的 resolved 值为 undefined = 未就绪、继续等；非 undefined = 终局。
 *  poll 可为 async（内部 await）——不 await 的话 Promise 对象本身恒非 undefined，窗口即失效。
 *  传 boolean 谓词会把首个 false 当终局立即返回——boolean 条件必须包成 `cond ? true : undefined`。 */
async function waitUntil<T>(
  poll: () => T | undefined | Promise<T | undefined>,
  deadlineMs: number,
  intervalMs = 200,
): Promise<T | undefined> {
  const end = Date.now() + deadlineMs
  while (Date.now() < end) {
    const v = await poll()
    if (v !== undefined) return v
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return poll()
}

/** pi task 子进程 pid 快照（共享 piTaskProcessSnapshot，argv 含 subagents/sessions）。 */
function taskPids(): Set<number> {
  return new Set(piTaskProcessSnapshot().processes.map((p) => p.pid))
}

interface SubagentListItem { // oe-exempt:20260927:test:e2e 剧本内视图形状声明（DOM mock 类型，非架构契约范围）
  subagentId: string
  sessionFile: string | null
  slug: string
  status: string
  turns?: number
  task?: string
}

/** 查 subagent 列表（session.getSubagents）。 */
async function getSubagents(port: number, sid: string): Promise<SubagentListItem[]> {
  const reply = await wsRoundTrip(port, {
    type: 'session.getSubagents',
    id: `cr-list-${Date.now()}`,
    payload: { sessionId: sid },
  }, `cr-list-${Date.now()}`, 15_000)
  const payload = (reply.payload ?? {}) as { subagents?: SubagentListItem[] }
  return payload.subagents ?? []
}

test('CR (batch real): chat 轮 idle pi task 子进程退出（V5①）+ revive 冷续写新子进程 ≤5s 历史完整（V5②③④）', async ({ }, testInfo) => {
  applyRealTrackGate(test, { timeoutMs: 420_000, tag: 'batch-cr' })

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-batch-cr-'))
  seedDataDir(dataDir)
  const { page, cleanup } = await launchRealApp({ dataDir })
  let listen: { ws: { close: () => void }; events: WsFrame[] } | undefined
  try {
    const port = await waitRealAppReady(page, dataDir, 'batch-cr')
    await page.screenshot({ path: testInfo.outputPath('cr-ready.png'), fullPage: true })

    const createReply = await wsRoundTrip(port, {
      type: 'session.create',
      id: 'cr-create',
      payload: { cwd: SAMPLE_PROJECT, label: 'batch-cr-chat-revive' },
    }, 'cr-create')
    const { sid, sub } = await openMainListenWs(port, createReply)
    listen = sub

    const taskBase = taskPids()

    // ── 预热 turn（主 session JSONL 首次 flush 触发）：pi session 延迟写入——首条
    // assistant 消息前文件不存在（AGENTS.md pi session 规则）。subagentAction 通道
    // 不经主 LLM，若不先产生一轮主对话，主 session 文件不落盘 → getSubagents 派生视图
    // （entry 游标 + 运行日志 tail 读 JSONL）恒空。真实用户场景 = 先有对话再派
    // subagent，预热 turn 与之同构。 ──
    const warmReply = await wsRoundTrip(port, {
      type: 'message.send',
      id: 'cr-warm',
      // 工具调用型 prompt（真机已验证
      // 该形态的完整事件链；纯文本轮曾观察 LLM 零响应，规避之）
      payload: { sessionId: sid, content: 'First run `echo ready` using the bash tool, wait for it to finish, then reply with only the word READY. [CR-WARM-7776]' },
    }, 'cr-warm', 30_000)
    expect(warmReply.type, '预热 prompt 应被接受').not.toBe('error')
    const warmDone = await waitUntil(
      () => (sub.events.some((e) => e.type === 'message.complete') ? true : undefined),
      MAIN_TURN_TIMEOUT_MS,
    )
    expect(warmDone, `预热 turn 未在 ${MAIN_TURN_TIMEOUT_MS}ms 内完成`).toBe(true)
    sub.events.length = 0

    // ── start：派 chat subagent（轮 1） ──
    const startReply = await wsRoundTrip(port, {
      type: 'session.subagentAction',
      id: 'cr-start',
      payload: { sessionId: sid, action: 'start', slug: WORKER_SLUG, task: FIRST_TASK },
    }, 'cr-start', 30_000)
    expect(startReply.type, 'start action 应被受理').not.toBe('error')

    // 轮 1 完成：子代理转 idle
    const idle1 = await waitUntil(async () => {
      const items = await getSubagents(port, sid).catch(() => [])
      return items.find((i) => i.slug === WORKER_SLUG && i.status === 'idle')
    }, ROUND_TIMEOUT_MS, 2_000)
    if (!idle1) {
      const items = await getSubagents(port, sid).catch(() => [])
      // items 元素含 task（派发任务文本）——对话数据载荷走 testInfo.outputPath
      writeBodyDiag(testInfo, 'batch-cr-round1-not-idle.json', {
        items,
        shellNow: taskPidsDetail(),
        dataDirTree: dirTree(dataDir, 2),
        runtimeLogsTail: readRuntimeLogs(dataDir).slice(-3000),
        piLogsTail: readPiLogs(dataDir).slice(-3000),
      })
    }
    expect(idle1, `轮 1 应在 ${ROUND_TIMEOUT_MS}ms 内转 idle（diag 含列表现场）`).toBeDefined()
    const subagentId = idle1!.subagentId
    console.log(`[batch-cr] 轮 1 idle：subagentId=${subagentId} turns=${idle1!.turns}`)

    // ── V5①：idle 后 pi task 子进程退出（chat 轮 idle 收尾 dispose） ──
    const taskBack1 = await waitUntil(() => (taskPids().size <= taskBase.size ? true : undefined), ORPHAN_GRACE_MS, 1_000)
    if (!taskBack1) {
      writeDiag('batch-cr-idle-shell-residue.json', {
        shellBase: [...taskBase],
        shellNow: [...taskPids()],
      })
    }
    expect(taskBack1, `轮 1 idle 后 pi task 子进程应退出（计数回落基线；${ORPHAN_GRACE_MS}ms 窗；G1 闲置零进程）`).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('cr-idle-shell-down.png'), fullPage: true })

    // ── V5②：revive（message）→ 新 pi task 子进程 ≤5s ──
    const reviveAt = Date.now()
    const msgReply = await wsRoundTrip(port, {
      type: 'session.subagentAction',
      id: 'cr-revive',
      payload: { sessionId: sid, action: 'message', subagentId, text: REVIVE_TEXT },
    }, 'cr-revive', 30_000)
    expect(msgReply.type, 'message action 应被受理（@ 定向通道）').not.toBe('error')
    const respawnSeen = await waitUntil(() => {
      const now = taskPids()
      return [...now].find((p) => !taskBase.has(p))
    }, REVIVE_SPAWN_BUDGET_MS, 100)
    const respawnMs = Date.now() - reviveAt
    const firstEvents = sub.events.map((e) => String(e['type']))
    if (!respawnSeen) {
      writeDiag('batch-cr-revive-spawn-slow.json', {
        respawnMs,
        shellNow: [...taskPids()],
        shellBase: [...taskBase],
        eventsSeen: firstEvents,
      })
    }
    expect(respawnSeen, `revive 后新 pi task 子进程应在 ${REVIVE_SPAWN_BUDGET_MS}ms 内 respawn（实际 ${respawnMs}ms；超线归因 spawn/握手/续写分段）`).toBeTruthy()
    console.log(`[batch-cr] revive respawn：${respawnMs}ms（预算 ${REVIVE_SPAWN_BUDGET_MS}ms）；事件范围首批：${firstEvents.slice(0, 6).join(',') || '（无）'}`)

    // ── V5③：续写轮完成（running→idle，turns 增至 2） ──
    const idle2 = await waitUntil(async () => {
      const items = await getSubagents(port, sid).catch(() => [])
      const me = items.find((i) => i.subagentId === subagentId)
      return me && me.status === 'idle' && (me.turns ?? 0) >= 2 ? me : undefined
    }, ROUND_TIMEOUT_MS, 2_000)
    if (!idle2) {
      const items = await getSubagents(port, sid).catch(() => [])
      // items 元素含 task（派发任务文本）——对话数据载荷走 testInfo.outputPath
      writeBodyDiag(testInfo, 'batch-cr-round2-not-idle.json', { items })
    }
    expect(idle2, `续写轮应在 ${ROUND_TIMEOUT_MS}ms 内完成（turns≥2）`).toBeDefined()

    // ── V5④：历史完整（同 sessionFile 含两轮任务文本） ──
    const sessionFile = idle2!.sessionFile
    expect(sessionFile, 'record 派生视图应携带 sessionFile 路径').toBeTruthy()
    const sessionText = fs.readFileSync(sessionFile!, 'utf8')
    const hasRound1 = sessionText.includes('WL-CHAT-7777')
    const hasRevive = sessionText.includes('WL-CHAT-7778')
    if (!hasRevive) {
      // 归因采集：区分「续聊写进了别的 session 文件」（产品偏离同文件续写）与
      //「尚未 flush」（文件内容滞后）——尾部文本 + subagents 目录全清单一次判别。
      // sessionTextTail 是会话正文载荷，走 testInfo.outputPath（ADR-0063 I2——正文禁入 /tmp）
      writeBodyDiag(testInfo, 'batch-cr-revive-text-missing.json', {
        sessionFile,
        sessionTextTail: sessionText.slice(-2000),
        subagentsTree: dirTree(path.join(dataDir, 'agent', 'subagents'), 3),
        sessionsTree: dirTree(path.join(dataDir, 'agent', 'sessions'), 3),
      })
    }
    expect(hasRound1, 'session 文件应含轮 1 任务文本（冷续写历史完整）').toBe(true)
    expect(hasRevive, 'session 文件应含 revive 续聊文本（同文件续写）').toBe(true)

    // 收尾：续写轮 idle 后 pi task 子进程再次退出（idle dispose 对 revive 轮同样生效）
    const taskBack2 = await waitUntil(() => (taskPids().size <= taskBase.size ? true : undefined), ORPHAN_GRACE_MS, 1_000)
    expect(taskBack2, '续写轮 idle 后 pi task 子进程应再次退出（idle 收尾对每轮生效）').toBe(true)

    await page.screenshot({ path: testInfo.outputPath('cr-done.png'), fullPage: true })
    console.log(`[batch-cr] PASS：idle 退出 → revive respawn ${respawnMs}ms → turns=2 历史完整 → 再 idle 再退出`)
  } finally {
    await cleanupRealTrackApp({ closeListeners: () => listen?.ws.close(), cleanup, dataDir })
  }
})
