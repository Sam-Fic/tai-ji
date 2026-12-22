/**
 * HL3（acceptance.md case 表）：轻量形态——静态扫描阴性结论（这些「不存在」结论 e2e
 * 证不了，只能静态断言）：
 * ① supervisor.ts 不含已退役 sink 族符号（openSinkForDay / writeStderr /
 *    beginSinkRotation / sinkRotating）与管道 stderr spawn 形态（stdio: ['pipe','ignore','pipe']）；
 * ② supervisor.ts close() 两分支首动作 disarm（顺序契约：main 自发 close 不得误判为 holder 死亡）；
 * ③ holder/index.ts 组合根挂 stdout 与 stderr 两个 error 守卫（守卫 A）；
 * ④ log-retention 固定名集含 holder stderr 文件名且与 stderr-file 常量同源（孤儿写入陷阱防线）；
 * ⑤ holder 目录与 main.ts 不新增系统通知调用（用户可见面复用既有 runtime-failed 链路）。
 *
 * env 卫生：数据目录为探针自建 tmp（selfCleanEnv），不触碰真实 ~/.taiji。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { selfCleanEnv } from './lib/probe-env.mjs'

const MAIN_DIR = join(import.meta.dirname, '..', '..', '..')
const supervisorSrc = readFileSync(join(MAIN_DIR, 'holder/supervisor.ts'), 'utf8')
const holderIndexSrc = readFileSync(join(MAIN_DIR, 'holder/index.ts'), 'utf8')
const retentionSrc = readFileSync(join(MAIN_DIR, 'logs/log-retention.ts'), 'utf8')
const stderrFileSrc = readFileSync(join(MAIN_DIR, 'holder/stderr-file.ts'), 'utf8')
const mainSrc = readFileSync(join(MAIN_DIR, 'main.ts'), 'utf8')

function assertAbsent(src, needle, label) {
  if (src.includes(needle)) throw new Error(`${label}: retired symbol/shape present: ${needle}`)
}

/** close() 方法体首动作 = disarm（顺序契约的静态面）：抓方法签名后第一个非注释语句。 */
function assertCloseStartsWithDisarm(src) {
  const match = /async close\(\): Promise<void> \{\n((?:[^\n]*\n)+?)\}/.exec(src)
  if (!match) throw new Error('close() method signature not found')
  const lines = match[1].split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('//'))
  const firstStatement = lines[0] ?? ''
  if (!firstStatement.startsWith('this.lostWatch?.disarm()')) {
    throw new Error(`close() first statement is not disarm: "${firstStatement}"（main 自发 close 会误判为 holder 死亡）`)
  }
}

if (!supervisorSrc.includes("import { openHolderStderrFile } from './stderr-file.js'")) {
  throw new Error('supervisor no longer wires the stderr file form (stderr-file import missing)')
}
for (const retired of ['openSinkForDay', 'writeStderr', 'beginSinkRotation', 'sinkRotating']) {
  assertAbsent(supervisorSrc, retired, 'sink family')
}
assertAbsent(supervisorSrc, "stdio: ['pipe', 'ignore', 'pipe']", 'pipe stderr spawn shape')
assertCloseStartsWithDisarm(supervisorSrc)

const stdoutGuard = holderIndexSrc.includes('installStdioErrorGuard(process.stdout)')
const stderrGuard = holderIndexSrc.includes('installStdioErrorGuard(process.stderr)')
if (!stdoutGuard || !stderrGuard) throw new Error(`holder index guards missing (stdout=${stdoutGuard} stderr=${stderrGuard})`)

// 文件名单一事实源（dmg-r1-5）：stderr-file 导出 HOLDER_STDERR_LOG_NAME，log-retention 必须
// 导入消费同一常量（两侧对拍，而不是各自硬编码字面量——单边改名会让活跃 holder stderr 命中
// pi- 前缀被超龄 unlink，holder 继续写已删 inode 静默丢日志）。
const stderrNameMatch = /export const HOLDER_STDERR_LOG_NAME = '([^']+)'/.exec(stderrFileSrc)
if (!stderrNameMatch) throw new Error('holder/stderr-file.ts does not export HOLDER_STDERR_LOG_NAME')
const holderStderrLogName = stderrNameMatch[1]
if (!retentionSrc.includes("import { HOLDER_STDERR_LOG_NAME } from '../holder/stderr-file.js'")) {
  throw new Error('log-retention does not consume HOLDER_STDERR_LOG_NAME from holder/stderr-file (name would drift)')
}
const fixedSetMatch = /const FIXED_NAME_STDERR_FILES = new Set\(\[([^\]]*)\]\)/.exec(retentionSrc)
if (!fixedSetMatch || !fixedSetMatch[1].includes('HOLDER_STDERR_LOG_NAME')) {
  throw new Error(`log-retention fixed-name set does not use HOLDER_STDERR_LOG_NAME (value=${holderStderrLogName})`)
}

// C14 扩面：holder 全目录非测试 .ts（组合根 + supervisor/controller 等全部生产文件）+ main.ts
const holderNotificationSrcs = readdirSync(join(MAIN_DIR, 'holder'))
  .filter((f) => f.endsWith('.ts'))
  .map((f) => [`holder/${f}`, readFileSync(join(MAIN_DIR, 'holder', f), 'utf8')])
for (const [name, src] of [...holderNotificationSrcs, ['main.ts', mainSrc]]) {
  if (src.includes('new Notification(')) throw new Error(`${name}: system notification call present (user-visible surface must reuse runtime-failed chain)`)
}

selfCleanEnv('holder-hl3-scan-')
console.log('static-scan=ok')
