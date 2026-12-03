import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 扫描边界 = 判定器生产源码（scripts/compat 根下 *.mjs）。探针资产
// （probe/ 与 fixtures/）本身要驱动真实进程、等事件、消费 pi 事件名，
// 把它们纳入扫描会让「判定器零 pi 词汇、零墙钟」这条保护恒红而失效——
// 判定器不含 pi 事件名与墙钟判死，探针也不该被当作判定器源码判定。
const root = fileURLToPath(new URL('../../../', import.meta.url))
const scannerRoot = join(root, 'scripts/compat')
const protocol = await readFile(join(root, 'packages/runtime/src/infra/pi/pi-protocol.ts'), 'utf8')
const section = protocol.match(/export const PI_EVENT_NAMES = \[([\s\S]*?)\] as const/)?.[1] ?? ''
const names = [...section.matchAll(/'([^']+)'/g)].map((match) => match[1])

async function productionSources(directory) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => join(directory, entry.name))
    .sort()
}

let vocabulary = true
let wallclock = true
for (const path of await productionSources(scannerRoot)) {
  const source = await readFile(path, 'utf8')
  if (names.some((name) => source.includes(`'${name}'`) || source.includes(`"${name}"`))) vocabulary = false
  if (/\b(?:setTimeout|setInterval|Date\.now)\s*\(/.test(source)) wallclock = false
}
if (!vocabulary) throw new Error('pi vocabulary leaked into compat scripts')
if (!wallclock) throw new Error('wallclock decision leaked into compat scripts')
console.log('no-pi-vocabulary')
console.log('no-wallclock-timeout')
