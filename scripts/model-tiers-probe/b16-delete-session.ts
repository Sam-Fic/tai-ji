// scripts/model-tiers-probe/b16-delete-session.ts
//
// B16 删会话随树回收轻量探针（进程内驱动 runtime 会话删除链，tmp dataDir）：预置
// ext-sessions/<sid>/model-tiers.json（+ 同树其它域文件）→ cascadeDeleteSessionContent
// 真实级联（真实 trash / trashDirectory / reap / scheduler 分片清点）→ 断言：
//   ① 会话树整目录消失（mac = 进废纸篓 / 非 mac = 递归删降级，acceptance 已知风险 6 的
//      跨平台口径——本探针不断言废纸篓内部位置，只断言原位置不复存在）；
//   ② 树内 model-tiers.json 随树回收（删除链无逐文件清单，整树 trash 结构性覆盖）；
//   ③ 树内其它域文件同批回收；主会话文件走 trash（文件级通道）；
//   ④ 结果结构 sessionTreeTrashed=true、failures 空、schedulerShard=absent。
//
// 运行形态（acceptance.md B16 行）：cd packages/runtime && node --import tsx ../../scripts/model-tiers-probe/b16-delete-session.ts
// 输出契约：PASS/FAIL 行 + RESULT fail=M pass=N 尾行（harness Probe 同款）；exit 0/1。
//
// 探针环境隔离：mkdtemp 自建自删 + 剥 TAIJI_AGENT_PACKAGED + TAIJI_AGENT_DATA_DIR 显式
// 注入 tmp（先于 runtime 模块 import，同 b7 样板）。mac 上真实 trash 会把会话树移入
// 废纸篓（与真实删会话行为一致，属预期副产物；tmp dataDir 其余部分脚本结束时递归删除）。
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ASSEMBLY_FAILURE_EXIT, JSON_PRINT_INDENT, Probe } from './harness.mjs'

const probe = new Probe()

// 环境隔离（b7 样板）：tmp 数据根 + 剥除宿主继承链。env 注入先于 runtime 模块 import。
delete process.env.TAIJI_AGENT_PACKAGED
const dataDir = mkdtempSync(join(tmpdir(), 'mt-b16-data-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir

const SID = 'b16-probe-session-a1' // 合法 pi 会话 id 形态（isPiSessionId 白名单内）

const RUNTIME_URLS = {
  cascade: new URL('../../packages/runtime/src/services/session/session-content-cascade.ts', import.meta.url).href,
  trash: new URL('../../packages/runtime/src/infra/system/trash.ts', import.meta.url).href,
  reaper: new URL('../../packages/runtime/src/services/session/background-task-reaper.ts', import.meta.url).href,
  shardPurge: new URL('../../packages/runtime/src/services/session/scheduler-shard-purge.ts', import.meta.url).href,
  archivePaths: new URL('../../packages/runtime/src/services/archive/archive-paths.ts', import.meta.url).href,
}

try {
  const { cascadeDeleteSessionContent } = await import(RUNTIME_URLS.cascade)
  const { trash, trashDirectory } = await import(RUNTIME_URLS.trash)
  const { reapSessionBackgroundTasks } = await import(RUNTIME_URLS.reaper)
  const { purgeSchedulerShard } = await import(RUNTIME_URLS.shardPurge)
  const { SESSION_SIDECAR_EXTS } = await import(RUNTIME_URLS.archivePaths)
  const { getPiAgentDir, getSessionStoreDir } = await import(
    new URL('../../packages/shared/src/paths.ts', import.meta.url).href
  )
  const { getSessionsDir } = await import(
    new URL('../../packages/runtime/src/infra/pi/pi-paths.ts', import.meta.url).href
  )

  // ── 预置：会话树（model-tiers.json + 其它域文件）+ pi 主会话文件 + 空会话池 ──
  const agentDir = getPiAgentDir()
  const sessionsRoot = getSessionsDir()
  const sessionStoreRoot = getSessionStoreDir()
  const treeDir = join(sessionStoreRoot, SID)
  const tierFilePath = join(treeDir, 'model-tiers.json')
  const otherDomainPath = join(treeDir, 'attachments', 'b16-other-domain.txt')
  const cwd = mkdtempSync(join(tmpdir(), 'mt-b16-cwd-'))
  mkdirSync(join(agentDir, 'sessions'), { recursive: true })
  mkdirSync(join(treeDir, 'attachments'), { recursive: true })
  writeFileSync(tierFilePath, `${JSON.stringify({ version: 1, tiers: [{ id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' }] }, null, JSON_PRINT_INDENT)}\n`)
  writeFileSync(otherDomainPath, 'b16 sibling domain file\n')
  const sessionFilePath = join(sessionsRoot, 'proj', `${SID}.jsonl`)
  mkdirSync(join(sessionsRoot, 'proj'), { recursive: true })
  // 最小合法 JSONL（无子代理引用锚——引用并集扫描空集，无 fork 回退保留项）
  writeFileSync(sessionFilePath, `${JSON.stringify({ type: 'user', text: 'b16' })}\n`)

  probe.assert('preset:tier-file-exists', existsSync(tierFilePath), tierFilePath)
  probe.assert('preset:tree-other-domain', existsSync(otherDomainPath), otherDomainPath)

  // ── 驱动真实删除链（deps 全真实实现：trash 通道 / 收殓 / 分片清点；sidecar 段内联
  //    SESSION_SIDECAR_EXTS 词表循环 = session-lifecycle.purgeSessionSidecars 的同词表
  //    best-effort 形态——该方法是服务私有方法，级联模块对它只持回调位）──
  const warnings: string[] = []
  const result = await cascadeDeleteSessionContent(
    {
      sessionId: SID,
      sessionFilePath,
      agentDir,
      sessionsRoot,
      sessionStoreRoot,
      cwd,
      skipIfMainFileMissing: false, // scanned 分支语义：主文件在删（真实 delete 路径）
    },
    {
      trash: (filePath) => trash(filePath),
      trashSessionTree: (dirPath) => trashDirectory(dirPath),
      purgeMainSidecars: (filePath) => {
        for (const ext of SESSION_SIDECAR_EXTS) {
          try { unlinkSync(filePath + ext) } catch { void 0 }
        }
      },
      reapBackgroundTasks: (dir, sid) => reapSessionBackgroundTasks(dir, sid),
      purgeSchedulerShard: (dir, sessionCwd, sid) => purgeSchedulerShard(dir, sessionCwd, sid),
      warn: (message) => { warnings.push(message) },
    },
  )

  // ── 断言 ──
  probe.assert('tree-trashed-flag', result.sessionTreeTrashed === true, `sessionTreeTrashed=${result.sessionTreeTrashed}`)
  const treeGone = !existsSync(treeDir)
  probe.assert('tree-dir-gone', treeGone, `treeDir=${treeDir} exists=${!treeGone}`)
  // 核心断言（acceptance contains: TIER_FILE_TRASHED=1）：档位文件随整树回收，原位置不复存在。
  probe.assert('tier-file-trashed', treeGone && !existsSync(tierFilePath), `TIER_FILE_TRASHED=${treeGone ? 1 : 0}`)
  probe.assert('other-domain-reclaimed', !existsSync(otherDomainPath), `otherDomainGone=${!existsSync(otherDomainPath)}`)
  probe.assert('main-file-trashed', !existsSync(sessionFilePath), `mainFileGone=${!existsSync(sessionFilePath)}`)
  probe.assert('no-failures', result.failures.length === 0, `failures=${result.failures.join(' | ') || '(none)'}`)
  probe.assert('scheduler-shard-absent', result.schedulerShard === 'absent', `schedulerShard=${result.schedulerShard}`)
  probe.assert('no-warning-lines', warnings.length === 0, `warnings=${warnings.length}`)
  probe.assert('reference-scan-ok', result.referenceScan === 'ok', `referenceScan=${result.referenceScan}`)

  // 清场：tmp 数据根递归删除（mac 废纸篓内的树属真实删除链副产物，保留不动）
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
} catch (err) {
  console.error('[b16] assembly failed:', err instanceof Error ? err.stack : err)
  process.exit(ASSEMBLY_FAILURE_EXIT)
}

process.exit(probe.finish())
