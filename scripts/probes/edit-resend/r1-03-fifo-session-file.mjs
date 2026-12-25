#!/usr/bin/env node
/**
 * R1-03 翻转探针（盘面增信退役后的现行契约版）：复核以 pi 内存树为权威（信令 resolve 后
 * get_entries 复核），编排不再读 session 文件——sessionFilePath 零读取，FIFO / 缺锚 / 只读
 * 形态均不阻塞不拒绝（旧 64KB 尾读 label 锚校验 / FIFO 守卫 / stat 门全链已删）。
 *
 * 形态（子进程实跑 + 宿主超时看护，探针自身带超时）：
 *   regular-anchor  常规文件 → edited:true（不读盘）
 *   regular-missing 常规文件、无锚 → edited:true 且零 sessionFilePath 读取（盘面增信已删）
 *   absent          view 无 sessionFilePath → edited:true
 *   fifo            sessionFilePath = FIFO（无写端）→ 秒级结束 edited:true（不 open 不阻塞）
 *
 * 运行（cwd = packages/runtime）：
 *   pnpm exec tsx ../../scripts/probes/edit-resend/r1-03-fifo-session-file.mjs
 */
import { spawnSync } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const self = fileURLToPath(import.meta.url)

if (process.argv[2] === '--child') {
  const mode = process.argv[3]
  const dir = process.argv[4]
  process.env.TAIJI_AGENT_DATA_DIR = dir
  const { buildHarness } = await import('./a-lib.mjs')
  const TARGET_UUID = 'u-22222222-2222-4222-8222-222222222222'
  const h = buildHarness({ targetUuid: TARGET_UUID })
  if (mode !== 'absent') {
    const p = join(dir, `session-${mode}.jsonl`)
    if (mode === 'regular-anchor') {
      writeFileSync(p, `${JSON.stringify({ type: 'message', id: 'e3' })}\n${JSON.stringify({ type: 'label', id: 'L11', parentId: 'e1', label: 'taiji:edited', targetId: 'e2' })}\n`)
    } else if (mode === 'regular-missing') {
      writeFileSync(p, `${JSON.stringify({ type: 'message', id: 'e3' })}\n`)
    } else if (mode === 'fifo') {
      execFileSync('mkfifo', [p])
    }
    let reads = 0
    // 读取点打点：getSession(sid).sessionFilePath 取值之后紧邻的就是 lstat/openSync
    Object.defineProperty(h.view, 'sessionFilePath', {
      get() { reads += 1; process.stdout.write(`CHILD-STEP sessionFilePath-read#${reads}\n`); return p },
      enumerable: true,
    })
  }
  process.stdout.write('CHILD-STEP before-edit\n')
  let reply
  try {
    reply = await h.orchestrator.editAndResend(h.SID, TARGET_UUID, 'EDITED-R1-03', 'u-33333333-3333-4333-8333-333333333333')
  } catch (e) {
    reply = { threw: String(e) }
  }
  process.stdout.write(`CHILD-DONE ${JSON.stringify(reply)}\n`)
  process.exit(0)
}

const results = []
const check = (id, ok, detail) => {
  results.push({ id, ok: !!ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

const runtimeDir = join(repoRoot, 'packages', 'runtime')
const runChild = (mode) => {
  const dir = mkdtempSync(join(tmpdir(), `r1-03-${mode}-`))
  const started = Date.now()
  const r = spawnSync('pnpm', ['exec', 'tsx', self, '--child', mode, dir], {
    cwd: runtimeDir, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
  })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const rec = {
    mode,
    ms: Date.now() - started,
    timedOut: r.error?.code === 'ETIMEDOUT' || (r.signal !== null && r.status === null),
    signal: r.signal,
    status: r.status,
    done: /CHILD-DONE /.test(out),
    pathRead: /CHILD-STEP sessionFilePath-read/.test(out),
    reply: (out.match(/CHILD-DONE (.*)/) ?? [])[1] ?? null,
  }
  rmSync(dir, { recursive: true, force: true })
  return rec
}

const anchor = runChild('regular-anchor')
check('正对照 regular-anchor：常规文件 → edited:true 且零 sessionFilePath 读取（无盘面验证）',
  anchor.done && !anchor.timedOut && /"ok":true/.test(anchor.reply ?? '') && !anchor.pathRead, anchor)

const missing = runChild('regular-missing')
check('反证 regular-missing：文件尾无锚 → 仍 edited:true 且零 sessionFilePath 读取（盘面增信已删）',
  missing.done && !missing.timedOut && /"ok":true/.test(missing.reply ?? '') && !missing.pathRead, missing)

const absent = runChild('absent')
check('对照 absent：无 sessionFilePath → edited:true（与有路径形态同契约）',
  absent.done && !absent.timedOut && /"ok":true/.test(absent.reply ?? ''), absent)

const fifo = runChild('fifo')
check('翻转点 fifo：sessionFilePath 为 FIFO → 秒级结束 edited:true（不 open 不阻塞、零 sessionFilePath 读取）',
  fifo.done && !fifo.timedOut && /"ok":true/.test(fifo.reply ?? '') && !fifo.pathRead, fifo)

const failed = results.filter((r) => !r.ok)
process.stdout.write(`SUMMARY r1-03-fifo-session-file ${results.length - failed.length}/${results.length}\n`)
process.exit(failed.length > 0 ? 1 : 0)
