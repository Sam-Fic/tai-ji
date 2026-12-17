#!/usr/bin/env node
/**
 * B6 真机探针：真实双进程并发 resume 互斥锁 + 属主死亡 CAS 接管 + worktree-registry 迁离核验。
 *
 * ① 两个独立 Node 子进程（Ready-gate 对齐后近同时）对同一 interrupted run 发起
 *   resume：恰 1 个成功（落 1 条 run.resumed），另 1 个锁占用拒绝（lock_held），
 *   终态磁盘零 .lock 残留。
 * ② 持锁子进程被 SIGKILL 强杀留残锁目录 → 新子进程 resume 经 owner.json 属主
 *   死亡 CAS 原地接管成功（确定性事实，无时间窗）。
 * ③ worktree-registry.ts 已迁离 proper-lockfile：静态零引用 + 动态 add/remove
 *   真锁链路可用。
 *
 * 运行：node scripts/probes/workflow-redesign/b6-concurrent-resume-lock.mjs
 * 通过判据：exit 0 且输出含 B6_PASS。资源键独占：不与其他真机探针并发跑。
 */
import { writeFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  registerTsHook, importEngine, createEngineRig, makeFakePorts, deferred,
  journalPathOf, runsDirOf, readEvents, waitForEvent, waitFor, waitForView,
  writeWorkflowScript, childDriverSource, tsHookFileSource, spawnChild, repo,
  obs, fact, finish,
} from './b37-lib.mjs'

const LABEL = 'B6'
registerTsHook()

const driverPath = join('/tmp', `wf2-b6-driver-${process.pid}.mjs`)
const hookPath = join('/tmp', `wf2-b6-hook-${process.pid}.mjs`)
writeFileSync(driverPath, childDriverSource())
writeFileSync(hookPath, tsHookFileSource())

/** 台架：起一个带在途步骤的 run 并中断落盘（interrupted + step0 running 残留）。 */
async function makeInterruptedRun(rig, scriptBody, behaviors) {
  const { reduce, Workflow2Engine } = await importEngine()
  const fake = makeFakePorts({ behaviors })
  const engine = new Workflow2Engine(fake.ports)
  const scriptPath = writeWorkflowScript(rig.projectDir, `b6-${Math.random().toString(36).slice(2, 8)}`, scriptBody)
  const run = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args: {} })
  const jp = journalPathOf(rig, run.runId)
  await waitForEvent(jp, (e) => e.type === 'step.started', 30000)
  await engine.interruptRun(rig.rootSessionId, run.runId, 'shutdown', 'b6 probe interrupt')
  const view = await waitForView(jp, reduce, (v) => v.lifecycle === 'interrupted', 30000)
  if (view?.lifecycle !== 'interrupted') throw new Error('setup run never interrupted')
  return { runId: run.runId, jp }
}

// ── ① 双进程并发 resume：恰一成功，另一锁占用拒绝，零 .lock 残留 ─────────────────

async function concurrentResumeRace() {
  const rig = createEngineRig('b6race')
  const gate = deferred()
  const { runId, jp } = await makeInterruptedRun(rig, `
await agent({ prompt: "long step", name: "s0" });
return "done";
`, {
    s0: async () => {
      await gate.promise.catch(() => undefined)
      return { ok: false, error: { code: 'aborted', message: 'gate released' }, durationMs: 1 }
    },
  })
  const spec = { mode: 'resume', rootSessionId: rig.rootSessionId, runId, journalPath: jp, dataDir: rig.dataDir, gate: 'stdin' }
  const a = spawnChild(driverPath, hookPath, spec)
  const b = spawnChild(driverPath, hookPath, spec)
  // Ready-gate（stdin 事件驱动）：双子进程引擎 import 完成后同时放行——亚毫秒级
  // 同时进入 resumeRun，锁竞争窗口确定性覆盖临界区（条件 = 双 READY 信号，非盲等）
  const ready = await waitFor(() => (a.outNow().includes('READY') && b.outNow().includes('READY') ? true : undefined), 30000)
  if (!ready) throw new Error(`children never ready: A=${a.outNow()} B=${b.outNow()}`)
  a.release()
  b.release()
  const [ra, rb] = await Promise.all([a.done, b.done])
  fact('race-A', `${ra.code}:${ra.out.trim().replace(/\n/g, ' | ')}`)
  fact('race-B', `${rb.code}:${rb.out.trim().replace(/\n/g, ' | ')}`)

  const outcomes = [ra, rb]
  const winners = outcomes.filter((r) => r.code === 0 && r.out.includes('RESUMED'))
  const losers = outcomes.filter((r) => r.code === 1 && r.out.includes('"code":"lock_held"'))
  obs('B6_exactly_one_winner', winners.length === 1, `winners=${winners.length}`)
  obs('b6_one_lock_held_loser', losers.length === 1, `losers=${losers.length}`)

  const events = readEvents(jp) ?? []
  const resumedCount = events.filter((e) => e.type === 'run.resumed').length
  obs('b6_single_resumed_event', resumedCount === 1, resumedCount)

  // 终态零 .lock 残留（胜者 finally 删除；败者从未建）
  const residue = waitFor(() => {
    const entries = readdirSync(runsDirOf(rig))
    return entries.every((e) => !e.endsWith('.lock')) ? true : undefined
  }, 10000)
  obs('B6_zero_lock_residue', (await residue) === true, readdirSync(runsDirOf(rig)).join(','))

  gate.resolve(undefined)
  rig.cleanup()
}

// ── ② SIGKILL 残锁 → owner.json 属主死亡 CAS 接管 ────────────────────────────────

async function deadOwnerTakeover() {
  const rig = createEngineRig('b6takeover')
  const gate = deferred()
  const { runId, jp } = await makeInterruptedRun(rig, `
await agent({ prompt: "long step", name: "s0" });
return "done";
`, {
    s0: async () => {
      await gate.promise.catch(() => undefined)
      return { ok: false, error: { code: 'aborted', message: 'gate released' }, durationMs: 1 }
    },
  })
  const lockDir = `${jp}.lock`

  // 持锁进程：只取锁并长驻，随后被 SIGKILL（残锁制造者）。lockPath 传 journal 路径
  // （acquireLock 自追加 .lock → 锁目录 = <journal>.lock，与 resume 锁同族同径）。
  const holder = spawnChild(driverPath, hookPath, { mode: 'lock-only', lockPath: jp, dataDir: rig.dataDir })
  const locked = await waitFor(() => (holder.outNow().includes('LOCKED') ? true : undefined), 30000)
  if (!locked) throw new Error(`lock holder never acquired: ${holder.outNow()}`)
  const ownerRaw = await waitFor(() => (existsSync(join(lockDir, 'owner.json')) ? readFileSync(join(lockDir, 'owner.json'), 'utf8') : undefined), 10000)
  const owner = JSON.parse(ownerRaw ?? '{}')
  fact('residual-owner', ownerRaw?.trim())
  obs('b6_owner_record_present', Number.isInteger(owner.pid) && owner.pid > 0, ownerRaw?.trim())
  holder.kill()
  await holder.done
  // SIGKILL 后锁目录残留（属主记录在册、属主进程已死）
  obs('b6_residual_lock_dir', existsSync(lockDir), lockDir)

  // 新进程 resume → 属主死亡事实接管成功
  const taker = spawnChild(driverPath, hookPath, { mode: 'resume', rootSessionId: rig.rootSessionId, runId, journalPath: jp, dataDir: rig.dataDir })
  const takerResult = await taker.done
  fact('takeover', `${takerResult.code}:${takerResult.out.trim().replace(/\n/g, ' | ')}`)
  obs('B6_takeover_resumed', takerResult.code === 0 && takerResult.out.includes('RESUMED'), takerResult.out)

  const events = readEvents(jp) ?? []
  obs('b6_takeover_resumed_event', events.filter((e) => e.type === 'run.resumed').length === 1, events.filter((e) => e.type === 'run.resumed').length)
  const residue = await waitFor(() => (!existsSync(lockDir) ? true : undefined), 10000)
  obs('b6_takeover_zero_lock_residue', residue === true, existsSync(lockDir))

  gate.resolve(undefined)
  rig.cleanup()
}

// ── ③ worktree-registry 迁离核验（静态零引用 + 动态真锁链路）────────────────────

async function worktreeRegistryMigration() {
  const src = readFileSync(join(repo, 'packages', 'subagent-core', 'src', 'execution', 'worktree', 'worktree-registry.ts'), 'utf8')
  obs('b6_static_no_proper_lockfile', !src.includes('proper-lockfile'), src.includes('proper-lockfile') ? 'proper-lockfile still referenced' : 'clean')
  obs('b6_static_no_old_lock_call', !src.includes('lockfile.lock(') && !src.includes('await lockfile'), 'old lock call absent')
  obs('b6_static_uses_shared_file_lock', src.includes('shared/file-lock'), 'acquireLockSync import present')

  // 动态：真 add/remove 链路（shared file-lock 互斥下 RMW）
  const rig = createEngineRig('b6wt')
  const { WorktreeRegistry } = await import(join(repo, 'packages', 'subagent-core', 'src', 'execution', 'worktree', 'worktree-registry.ts'))
  const registry = new WorktreeRegistry(rig.tmp)
  const entry = {
    repo: join(rig.tmp, 'repo'),
    branch: 'pi-sub-b6probe',
    checkout: join(rig.tmp, 'checkout'),
    pid: process.pid,
    createdAt: Date.now(),
  }
  await registry.add(entry)
  const loadedOnce = registry.load()
  obs('b6_registry_add_roundtrip', loadedOnce.some((e) => e.branch === entry.branch), loadedOnce.map((e) => e.branch).join(','))
  await registry.remove(entry.branch)
  obs('b6_registry_remove_roundtrip', registry.load().length === 0, registry.load().length)
  // 锁目录残留检查（<worktrees.json>.lock 应已删除）
  const lockResidue = existsSync(join(rig.tmp, 'subagents', 'worktrees.json.lock'))
  obs('b6_registry_zero_lock_residue', !lockResidue, lockResidue)
  rig.cleanup()
}

// ── 主编排 ───────────────────────────────────────────────────────────────────────

try {
  await concurrentResumeRace()
  await deadOwnerTakeover()
  await worktreeRegistryMigration()
  try { rmSync(driverPath, { force: true }) } catch { /* tmp best effort */ }
  try { rmSync(hookPath, { force: true }) } catch { /* tmp best effort */ }
  process.stdout.write('B6_PASS\n')
  process.exit(finish(LABEL))
} catch (err) {
  process.stdout.write(`B6_ABORT ${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
}
