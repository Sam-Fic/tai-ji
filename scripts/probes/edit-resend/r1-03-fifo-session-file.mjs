#!/usr/bin/env node
/**
 * R1-03 wave-3 翻转探针（复审探针 r1-03-fifo-session-file 的修复语义版）：盘面验证
 * openSync 前补 lstat 常规文件前置（镜像 session-model-tail-read.ts 既有口径）——FIFO /
 * 目录占位形态不再 openSync('r') 同步阻塞 runtime 主线程，按不确定态处置（防御性失效 +
 * nav-failed，不阻塞不挂起）。
 *
 * 形态（子进程实跑 + 宿主超时看护，探针自身带超时）：
 *   regular-anchor  常规文件、文件尾有锚 → edited:true（盘面验证放行不变）
 *   regular-missing 常规文件、无锚      → nav-failed（盘面验证确实在跑的反证）
 *   absent          view 无 sessionFilePath → 跳过验证 edited:true（fail-open 边界不变）
 *   fifo            sessionFilePath = FIFO（无写端）→ 秒级结束、nav-failed（R1-03 翻转点：
 *                   修复前 openSync 永久阻塞，30s 看护超时 SIGKILL）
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
check('正对照 regular-anchor：文件尾有锚 → 秒级结束、edited:true（盘面验证放行不变）',
  anchor.done && !anchor.timedOut && /"ok":true/.test(anchor.reply ?? '') && anchor.pathRead, anchor)

const missing = runChild('regular-missing')
check('反证 regular-missing：无锚 → nav-failed（盘面验证确实执行，非被跳过）',
  missing.done && !missing.timedOut && /"error":"nav-failed"/.test(missing.reply ?? '') && /label anchor missing/.test(missing.reply ?? ''), missing)

const absent = runChild('absent')
check('对照 absent：无 sessionFilePath → 跳过验证、秒级结束（fail-open 边界不变）', absent.done && !absent.timedOut && /"ok":true/.test(absent.reply ?? ''), absent)

const fifo = runChild('fifo')
check('翻转点 fifo：sessionFilePath 为 FIFO → 秒级结束（不再 openSync 阻塞）、nav-failed 防御性失效（R1-03 翻转点）',
  fifo.done && !fifo.timedOut && /"error":"nav-failed"/.test(fifo.reply ?? '') && fifo.pathRead, fifo)

const failed = results.filter((r) => !r.ok)
process.stdout.write(`SUMMARY r1-03-fifo-session-file ${results.length - failed.length}/${results.length}\n`)
process.exit(failed.length > 0 ? 1 : 0)
