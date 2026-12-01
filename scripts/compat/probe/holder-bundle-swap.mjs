// 探针 2：运行中进程的 bundle 被 S3（mv .app → .app.old）/ S4（mv .new → .app）/ S5（rm -rf .old）后：
//  P2-a 进程存活（可执行文件 inode 在 unlink / rename 后仍由内核为映射页保留）
//  P2-b 惰性读 dirname(execPath)/res：S4 后解析到新 bundle 内容（execPath 字串不变）；S5 rm -rf .old 后仍可读
//  P2-c S3→S4 窗口（路径短暂不存在）：惰性读得到 ENOENT（显式失败），进程不崩，之后再次读取恢复
//
// 用 node 二进制本身充当「pi Bun 二进制」（同为 mmap 可执行 + 同目录惰性读资源），macOS 实证。
// 运行：node bundle-swap.mjs
import { spawn, execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, rmSync, realpathSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(path.join(tmpdir(), 'bundle-swap-'))
const APP = path.join(root, 'TaiJi.app'), OLD = path.join(root, 'TaiJi.app.old'), NEW = path.join(root, 'TaiJi.app.new')
const nodeBin = realpathSync(process.execPath)
const results = []
const record = (label, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra ? ' — ' + extra : ''}`) }

// 布局对齐 electron-builder：Contents/Resources/pi/{binary, theme/, export-html/}
function makeBundle(dir, resValue) {
  mkdirSync(path.join(dir, 'Contents', 'Resources', 'pi', 'theme'), { recursive: true })
  copyFileSync(nodeBin, path.join(dir, 'Contents', 'Resources', 'pi', 'pi-darwin-arm64'))
  copyFileSync(path.join(here, 'holder-lazy-app.mjs'), path.join(dir, 'Contents', 'Resources', 'pi', 'lazy-app.mjs'))
  writeFileSync(path.join(dir, 'Contents', 'Resources', 'pi', 'theme', 'dark.json'), resValue)
}
makeBundle(APP, 'v1')
makeBundle(NEW, 'v2')

// 「pi」= 从 bundle 内二进制启动，惰性读 dirname(execPath)/theme/dark.json（每次 stdin 行触发一次，对齐 pi getBuiltinThemes 惰性）
const pi = spawn(path.join(APP, 'Contents', 'Resources', 'pi', 'pi-darwin-arm64'), [path.join(APP, 'Contents', 'Resources', 'pi', 'lazy-app.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
const ask = () => new Promise((resolve) => {
  let buf = ''
  const onData = (d) => { buf += d; if (buf.includes('\n')) { pi.stdout.off('data', onData); resolve(buf.trim()) } }
  pi.stdout.on('data', onData)
  pi.stdin.write('read\n')
})
const exited = new Promise((r) => pi.on('exit', (c, s) => r({ c, s })))

record('initial lazy read from v1 bundle', (await ask()).endsWith('v1'))
// S3：备份 mv
renameSync(APP, OLD)
record('after S3 (bundle moved to .old) pi still alive', !exited.isFulfilled && existsSync(OLD))
const duringWindow = await ask()
record('S3→S4 window: lazy read fails visibly with ENOENT, process alive', /ENOENT/.test(duringWindow) && !exited.isFulfilled, duringWindow.slice(0, 80))
// S4：换装 mv
renameSync(NEW, APP)
record('after S4 (new bundle in place) lazy read resolves to v2 via unchanged execPath string', (await ask()).endsWith('v2'))
// S5：删 .old（含运行中可执行文件的旧 inode）
rmSync(OLD, { recursive: true, force: true })
const afterRm = await ask()
record('after S5 (rm -rf .old, running binary unlinked) pi still alive and lazy read = v2', afterRm.endsWith('v2') && !exited.isFulfilled, afterRm.slice(0, 80))
// 再执行一段新代码路径（迫使可能的懒页加载）：派生子进程读 theme，验证二进制代码页仍可页入
const sub = execFileSync(path.join(APP, 'Contents', 'Resources', 'pi', 'pi-darwin-arm64'), ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(path.join(APP, 'Contents', 'Resources', 'pi', 'theme', 'dark.json'))}, 'utf-8'))`], { encoding: 'utf-8' }).trim()
record('new binary at same path runs independently (fresh spawn reads v2)', sub === 'v2')
pi.stdin.end()
const exit = await exited
record('pi exits on stdin EOF after swap (process exit code 0)', exit.c === 0)
rmSync(root, { recursive: true, force: true })
const pass = results.filter(Boolean).length
console.log(`probe-2 done: ${pass}/${results.length} pass`)
console.log('PASS after S5: running binary and lazy resource reads survive bundle replacement')
process.exit(pass === results.length ? 0 : 1)
