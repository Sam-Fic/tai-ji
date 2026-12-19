/**
 * T2（acceptance.md case 表）：真机——真实 Electron 二进制进程内安装生产守卫
 * （esbuild 打包 holder/stdio-guard.ts）→ closeSync(2) → 写 stderr → setImmediate
 * 存活标记 → exit 0；对照轮不装守卫同序列 → exit 1（证明失败面真实存在且守卫是
 * 唯一差异）。
 *
 * 绿信号：ebadf-guard-survived=ok + no-guard-control-exit-1=ok（exit 0）。
 * env 卫生：打包产物与 runner 均落探针自建 tmp（selfCleanEnv + workDir），不触碰
 * 真实 ~/.taiji，不污染源码树。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { selfCleanEnv } from './lib/probe-env.mjs'
import { electronBinary, packModule } from './lib/probe-build.mjs'

const GUARD_TS = fileURLToPath(new URL('../../stdio-guard.ts', import.meta.url))

const RUNNER_TAIL = `
import { closeSync } from 'node:fs'
// 先实例化 stderr（对齐真实事故时序：holder 的 stderr 流从启动起即存在并绑定 fd 2，
// 守卫在组合根安装时访问 process.stderr 即完成实例化；fd 随后失效）。实测不先访问
// 的话，closeSync(2) 后首次访问惰性 getter 建出的流绑不到失效 fd，write 不会失败，
// 失败面消失。
const stderrLive = process.stderr
void stderrLive
closeSync(2)
process.stderr.write('EBADF-PROBE')
// error 发射在 write 之后的 nextTick 链（先于任何 setImmediate，实测 3 层
// setImmediate 均未存活到）；存活标记在此之后执行，对照轮在彼处已未捕获 exit 1。
setImmediate(() => {
  process.stdout.write('ebadf-guard-survived=ok\\n')
  process.exit(0)
})
`

function runRunner(electronBin, runnerPath, { timeoutMs = 30_000, label } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(electronBin, [runnerPath], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    let stdout = ''
    child.stdout.on('data', (c) => { stdout += c })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`probe wait exceeded ${timeoutMs}ms: ${label}`))
    }, timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout })
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

const workDir = mkdtempSync(join(tmpdir(), 'holder-ebadf-runner-'))
selfCleanEnv()
let exitCode = 1
try {
  const electronBin = electronBinary()
  // 生产守卫模块以 esbuild 打包进 runner 同目录，runner 相对 import。
  await packModule(GUARD_TS, { outfile: join(workDir, 'stdio-guard.mjs') })
  writeFileSync(join(workDir, 'guard-runner.mjs'),
    `import { installStdioErrorGuard } from './stdio-guard.mjs'\ninstallStdioErrorGuard(process.stderr)\n${RUNNER_TAIL}`)
  writeFileSync(join(workDir, 'no-guard-runner.mjs'), RUNNER_TAIL)

  const guard = await runRunner(electronBin, join(workDir, 'guard-runner.mjs'), { label: 'guard runner exit' })
  if (guard.code !== 0 || !guard.stdout.includes('ebadf-guard-survived=ok')) {
    throw new Error(`guard runner expected exit 0 with survived marker, got code=${guard.code} stdout=${JSON.stringify(guard.stdout)}`)
  }
  console.log('ebadf-guard-survived=ok')

  const control = await runRunner(electronBin, join(workDir, 'no-guard-runner.mjs'), { label: 'no-guard control exit' })
  if (control.code !== 1) {
    throw new Error(`no-guard control expected exit 1 (uncaught stream error), got code=${control.code}`)
  }
  console.log('no-guard-control-exit-1=ok')
  exitCode = 0
} catch (error) {
  console.error(`PROBE-FAIL: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
process.exit(exitCode)
