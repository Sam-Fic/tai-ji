// darwin 平台 OS 机制探针（CI macos-latest 对照 + 本地自验）。
//
// 事实位（能力表运行层判定）：
// - bundle-swap 七项：运行中进程的 bundle 被 S3 mv 备份 / S4 换装 mv / S5 rm -rf 后进程存活、
//   S3→S4 窗口惰性读显式 ENOENT、S4 后惰性读解析到新内容（execPath 字串不变）、
//   同路径新二进制可独立运行、stdin EOF 退出码 0——piOutsideBundle 的内核 vnode / mmap 语义面。
// - lifeline 四场景：holder 生命线（stdin EOF 链 / main SIGKILL → 内核关 pipe → EOF 链 /
//   渡口 fd 3 继承 / 渡口 + 新 main 接管后 EOF 忽略）——keepsPiAlive 的持有面。
//
// 移植自 .run/tree-plant/independent-update/probes/holder/（mac 本地探针 7/7 + 12/12），
// 断言事实位逐条对齐；子脚本（holder / pi-sim / ferry-script 等）由 lib.writeChildScripts
// 落盘，逻辑与模板同源。
//
// 运行：node scripts/probe-platform/darwin.mjs

import { spawn, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { realpathSync } from 'node:fs'
import {
  Tap, createTempRoot, freshDir, killQuiet, readLineWhen, waitDead, waitExit, waitFile,
  writeChildScripts, copyExecutable,
} from './lib.mjs'

const tap = new Tap('platform-probe/darwin', 'darwin')
const root = createTempRoot()
const here = writeChildScripts(root)
/** 全程残留子进程登记：suite finally 统一 SIGKILL（清理不参与判定）。 */
const leftovers = []

// 布局对齐 electron-builder：Contents/Resources/pi/{binary, theme/, export-html/}
function makeBundle(dir, resValue) {
  mkdirSync(path.join(dir, 'Contents', 'Resources', 'pi', 'theme'), { recursive: true })
  copyExecutable(realpathSync(process.execPath), path.join(dir, 'Contents', 'Resources', 'pi', 'pi-darwin-arm64'))
  copyFileSync(path.join(here, 'lazy-app.mjs'), path.join(dir, 'Contents', 'Resources', 'pi', 'lazy-app.mjs'))
  writeFileSync(path.join(dir, 'Contents', 'Resources', 'pi', 'theme', 'dark.json'), resValue)
}

// ── bundle-swap 七项（模板 bundle-swap.mjs 逐项移植）────────────────────────────
try {
  const APP = path.join(root, 'TaiJi.app')
  const OLD = path.join(root, 'TaiJi.app.old')
  const NEW = path.join(root, 'TaiJi.app.new')
  makeBundle(APP, 'v1')
  makeBundle(NEW, 'v2')

  // 「pi」= 从 bundle 内二进制启动，惰性读 dirname(execPath)/theme/dark.json
  const pi = spawn(
    path.join(APP, 'Contents', 'Resources', 'pi', 'pi-darwin-arm64'),
    [path.join(APP, 'Contents', 'Resources', 'pi', 'lazy-app.mjs')],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  leftovers.push(pi.pid)
  // 每次问询写一行 + 等回显行（事件驱动）；模板同形态
  const ask = () => {
    pi.stdin.write('read\n')
    return readLineWhen(pi.stdout, (l) => l.startsWith('ok:') || l.startsWith('err:'))
  }
  let exitedSettled = false
  const exited = waitExit(pi).then((r) => { exitedSettled = true; return r })

  await tap.check('bundle-swap: initial lazy read from v1 bundle', async () => {
    const out = await ask()
    if (!out.endsWith('v1')) throw new Error(`expected ok:v1, got: ${out}`)
  })

  await tap.check('bundle-swap: S3 (mv bundle to .old) — pi still alive', async () => {
    renameSync(APP, OLD)
    if (exitedSettled) throw new Error('pi exited during S3')
    if (!existsSync(OLD)) throw new Error('.old path missing after rename')
  })

  await tap.check('bundle-swap: S3→S4 window — lazy read fails visibly with ENOENT, process alive', async () => {
    const during = await ask()
    if (!/ENOENT/.test(during)) throw new Error(`expected ENOENT in lazy read, got: ${during}`)
    if (exitedSettled) throw new Error('pi exited during the S3→S4 window')
  })

  await tap.check('bundle-swap: S4 (new bundle in place) — lazy read resolves v2 via unchanged execPath', async () => {
    renameSync(NEW, APP)
    const out = await ask()
    if (!out.endsWith('v2')) throw new Error(`expected ok:v2, got: ${out}`)
  })

  await tap.check('bundle-swap: S5 (rm -rf .old, running binary unlinked) — pi alive, lazy read = v2', async () => {
    rmSync(OLD, { recursive: true, force: true })
    const out = await ask()
    if (!out.endsWith('v2')) throw new Error(`expected ok:v2, got: ${out}`)
    if (exitedSettled) throw new Error('pi exited after S5')
  })

  await tap.check('bundle-swap: fresh spawn from new binary at same path reads v2', async () => {
    const out = execFileSync(
      path.join(APP, 'Contents', 'Resources', 'pi', 'pi-darwin-arm64'),
      ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(path.join(APP, 'Contents', 'Resources', 'pi', 'theme', 'dark.json'))}, 'utf-8'))`],
      { encoding: 'utf8' },
    ).trim()
    if (out !== 'v2') throw new Error(`expected v2 from fresh spawn, got: ${out}`)
  })

  await tap.check('bundle-swap: pi exits on stdin EOF after swap (exit code 0)', async () => {
    pi.stdin.end()
    const exit = await exited
    if (exit.code !== 0) throw new Error(`expected exit 0, got code=${exit.code} signal=${exit.signal}`)
  })
} catch (e) {
  tap.fail('bundle-swap: setup crashed (all seven checks skipped)', e instanceof Error ? e.message : String(e))
}

// ── lifeline 四场景（模板 lifeline.mjs 12 断言移植）────────────────────────────
try {
  const startSubMain = (dir, mode) => spawn(
    process.execPath,
    [path.join(here, 'sub-main.mjs'), path.join(here, 'holder.mjs'), dir, mode],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const readJsonLine = (stream) => readLineWhen(stream, (l) => l.startsWith('{')).then((l) => JSON.parse(l))

  // 场景 A：main 正常关闭生命线
  {
    const dir = freshDir(root, 'lifeline-A')
    const h = spawn(process.execPath, [path.join(here, 'holder.mjs'), dir], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, FERRY: '0' },
    })
    leftovers.push(h.pid)
    await waitFile(path.join(dir, 'holder-pids'))
    const info = JSON.parse(readFileSync(path.join(dir, 'holder-pids'), 'utf8'))
    leftovers.push(info.holder, info.pi)

    await tap.check('lifeline A: pi.ppid === holder while holder alive', async () => {
      const piPpid = readFileSync(path.join(dir, 'pi-ppid'), 'utf8').trim()
      if (piPpid !== String(info.holder)) throw new Error(`pi.ppid=${piPpid}, holder=${info.holder}`)
    })

    h.stdin.end()
    await waitFile(path.join(dir, 'holder-exited'))

    await tap.check('lifeline A: normal exit — pi exits on stdin EOF, holder exits after pi', async () => {
      // holder-exited 文件事件与进程终态之间有微小窗口——先等死再判（消除竞态）
      await waitDead(info.holder)
      await waitDead(info.pi)
      if (killCheck(info.holder) || killCheck(info.pi)) {
        throw new Error('holder or pi still alive after normal EOF shutdown')
      }
    })
    await tap.check('lifeline A: exit order is pi-exit → holder-exit', async () => {
      const order = readFileSync(path.join(dir, 'order'), 'utf8').trim()
      if (order !== 'pi-exit,holder-exit') throw new Error(`order=${order}`)
    })
  }

  // 场景 B：main 被 SIGKILL
  {
    const dir = freshDir(root, 'lifeline-B')
    const sub = startSubMain(dir, 'none')
    leftovers.push(sub.pid)
    const info = await readJsonLine(sub.stdout)
    leftovers.push(info.holder, info.pi)
    sub.kill('SIGKILL')
    await waitFile(path.join(dir, 'holder-exited'))

    await tap.check('lifeline B: main SIGKILL → kernel closes pipe → EOF chain → pi and holder both gone', async () => {
      await waitDead(info.holder)
      await waitDead(info.pi)
      if (killCheck(info.holder) || killCheck(info.pi)) {
        throw new Error(`holder/pi survived; reason=${readFileSync(path.join(dir, 'holder-exited'), 'utf8')}`)
      }
    })
    await tap.check('lifeline B: pi.ppid was holder (not 1) before main death', async () => {
      const piPpid = readFileSync(path.join(dir, 'pi-ppid'), 'utf8').trim()
      if (piPpid !== String(info.holder)) throw new Error(`pi.ppid=${piPpid}, holder=${info.holder}`)
    })
  }

  // 场景 C：渡口——升级脚本持 fd 3，脚本自然退出（= 失败升级，无新 main）
  {
    const dir = freshDir(root, 'lifeline-C')
    const sub = startSubMain(dir, 'no-attach')
    leftovers.push(sub.pid)
    const info = await readJsonLine(sub.stdout)
    leftovers.push(info.holder, info.pi, info.scriptPid)
    sub.kill('SIGKILL')
    await waitFile(path.join(dir, 'script-halfway'))

    // fd 3 存在性 + 类别：libuv 在 macOS 用 socketpair(AF_UNIX) 实现 stdio pipe，
    // lsof 形态为 unix（不是 PIPE）；判定接受两种（A14）
    await tap.check('lifeline C: updater script holds inherited fd 3 (holder stdin write end)', async () => {
      const lsof = execFileSync('lsof', ['-p', String(info.scriptPid), '-a', '-d', '3', '-F', 'tn'], { encoding: 'utf8' })
      if (!/t(unix|PIPE)/.test(lsof)) throw new Error(`fd 3 lsof form unexpected: ${lsof.replace(/\n/g, ' ')}`)
      if (!(info.holderStdinWriteFd >= 0)) throw new Error('holderStdinWriteFd not a raw fd')
    })
    await tap.check('lifeline C: sub-main gone after SIGKILL', async () => {
      if (killCheck(sub.pid)) throw new Error('sub-main still alive')
    })
    await tap.check('lifeline C: holder+pi survive main death while script holds fd 3', async () => {
      if (!killCheck(info.holder) || !killCheck(info.pi)) throw new Error('holder or pi died while fd 3 held')
    })
    await waitFile(path.join(dir, 'holder-exited'))
    await tap.check('lifeline C: script exit → fd 3 closed → EOF → pi shut down → holder exited (no orphan)', async () => {
      await waitDead(info.holder)
      await waitDead(info.pi)
      if (killCheck(info.holder) || killCheck(info.pi)) {
        throw new Error(`orphan left; reason=${readFileSync(path.join(dir, 'holder-exited'), 'utf8')}`)
      }
    })
  }

  // 场景 D：渡口 + 新 main 已接管
  {
    const dir = freshDir(root, 'lifeline-D')
    const sub = startSubMain(dir, 'attach')
    leftovers.push(sub.pid)
    const info = await readJsonLine(sub.stdout)
    leftovers.push(info.holder, info.pi, info.scriptPid)
    sub.kill('SIGKILL')
    await waitFile(path.join(dir, 'eof-ignored'))
    const newMainPid = Number(readFileSync(path.join(dir, 'new-main-pid'), 'utf8').trim())
    leftovers.push(newMainPid)

    await tap.check('lifeline D: script exit → EOF arrived → ferry+attached holder ignored EOF, pi alive', async () => {
      if (!killCheck(info.holder) || !killCheck(info.pi)) throw new Error('holder or pi died despite attached lifeline')
    })

    // 额外短命连接不 drop 已接管的生命线（attach 判定按连接计数）
    const s2 = net.connect(info.socket)
    await new Promise((r) => s2.once('connect', r))
    s2.destroy()
    await tap.check('lifeline D: extra short-lived connection does not drop the attached lifeline', async () => {
      if (!killCheck(info.holder) || !killCheck(info.pi)) throw new Error('extra connection dropped the lifeline')
    })

    process.kill(newMainPid, 'SIGTERM')
    await waitFile(path.join(dir, 'holder-exited'))
    await tap.check('lifeline D: attached main disconnected → pi shut down → holder exited', async () => {
      await waitDead(info.holder)
      await waitDead(info.pi)
      if (killCheck(info.holder) || killCheck(info.pi)) {
        throw new Error(`lifeline leak; reason=${readFileSync(path.join(dir, 'holder-exited'), 'utf8')}`)
      }
    })
  }
} catch (e) {
  tap.fail('lifeline: setup crashed (scenario checks skipped)', e instanceof Error ? e.message : String(e))
}

/** 场景断言用存活检查（反向语义：alive 返回 true 才 throw——与 lib.alive 互补，防读错方向）。 */
function killCheck(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const code = tap.summary()
killQuiet(leftovers)
rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
process.exit(code)
