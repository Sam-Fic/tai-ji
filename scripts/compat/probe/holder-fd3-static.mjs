import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const source = readFileSync(fileURLToPath(new URL('../../../apps/electron/main/update/updater-script.ts', import.meta.url)), 'utf8')
const mac = source.slice(source.indexOf('const MAC_UPDATER_TEMPLATE'), source.indexOf('const LINUX_UPDATER_TEMPLATE')).replaceAll('\\$', '$')
const commands = mac.split('\n').filter(line => !line.trimStart().startsWith('#') && /(?:&|&-)\s*$/.test(line))
const openClosesFd3 = commands.some(line => /^open "\$APP" 3<&-$/.test(line))
const backgroundClosesFd3 = commands.length > 0 && commands.every(line => / 3<&-$/.test(line))
const openIndex = mac.indexOf('open "$APP" 3<&-')
// S5b ack 等待随通道演进从 FIFO 阻塞读改为标志文件轮读；静态断言的语义不变：
// ack 等待必须发生在 open（拉起新 app）之后。
const ackIndex = mac.indexOf('rm -f "$ACK_FLAG"')
const ackReadAfterOpen = openIndex >= 0 && ackIndex > openIndex

assert(openClosesFd3, 'mac open must close fd 3')
assert(backgroundClosesFd3, 'every mac background command must close fd 3')
assert(ackReadAfterOpen, 'ferry ack read must follow open')
console.log(`open-closes-fd3=${openClosesFd3 ? 1 : 0}`)
console.log(`background-closes-fd3=${backgroundClosesFd3 ? 1 : 0}`)
console.log(`ack-read-after-open=${ackReadAfterOpen ? 1 : 0}`)
