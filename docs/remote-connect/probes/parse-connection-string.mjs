/**
 * 连接串编解码探针（acceptance case B7，轻量：进程内驱动 shared 真实源码）。
 *
 * 断言对象 = parseConnectionString / formatConnectionString 的对外可观察行为：
 * format→parse 往返、parse→format 恒等、各非法段整串拒绝（不部分放行）。
 * 运行：node --import tsx docs/remote-connect/probes/parse-connection-string.mjs（cwd = 任务仓根）
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const REPO_ROOT = process.cwd()
const shared = await import(pathToFileURL(join(REPO_ROOT, 'packages/shared/src/index.ts')).href)
const { parseConnectionString, formatConnectionString } = shared

let failures = 0
const ok = (label, cond) => {
  if (!cond) {
    failures += 1
    console.error(`  ✗ ${label}`)
  }
}

const TOKEN = 'f3a9c21e88b74d05a6c1e9f7b2d84a10c6f35e89a1d7b4c2e9f03a58d6b1c74f'
const ADDR = '192.168.1.20:8718'

// 1) format → parse 往返
const parts = { host: '192.168.1.20', port: 8718, token: TOKEN }
const roundTrip = parseConnectionString(formatConnectionString(parts))
ok('format→parse 往返还原三段', JSON.stringify(roundTrip) === JSON.stringify(parts))

// 2) parse → format 恒等（同一串再解析结果不变）
const s = `taiji-connect://${ADDR}/${TOKEN}`
ok('parse→format 恒等', formatConnectionString(parseConnectionString(s)) === s)

// 3) 合法形态：域名 host
ok('域名 host 可解析', JSON.stringify(parseConnectionString(`taiji-connect://mac-mini.local:8718/${TOKEN}`)) === JSON.stringify({ host: 'mac-mini.local', port: 8718, token: TOKEN }))

// 4) 非法输入整串拒绝（返回 null，不部分放行）
const invalid = [
  ['坏前缀', `taiji-connect2://${ADDR}/${TOKEN}`],
  ['http 形态不认', `http://${ADDR}/?token=${TOKEN}`],
  ['缺 token', `taiji-connect://${ADDR}/`],
  ['token 大写（判据只收小写 hex）', `taiji-connect://${ADDR}/${TOKEN.toUpperCase()}`],
  ['token 63 位', `taiji-connect://${ADDR}/${TOKEN.slice(1)}`],
  ['token 非 hex', `taiji-connect://${ADDR}/${'g'.repeat(64)}`],
  ['端口 0', `taiji-connect://${ADDR.replace('8718', '0')}/${TOKEN}`],
  ['端口 70000 越界', `taiji-connect://${ADDR.replace('8718', '70000')}/${TOKEN}`],
  ['缺端口', `taiji-connect://192.168.1.20/${TOKEN}`],
  ['缺 host', `taiji-connect://:8718/${TOKEN}`],
  ['空串', ''],
]
for (const [label, input] of invalid) {
  ok(`整串拒绝：${label}`, parseConnectionString(input) === null)
}

// 5) IPv6 括号形式：显式取舍为不支持（design.md 目标11），裸地址同样拒绝
ok('IPv6 括号形式不支持（登记的显式取舍）', parseConnectionString(`taiji-connect://[fd00::1]:8718/${TOKEN}`) === null)

if (failures > 0) {
  console.error(`RL-PROBE FAIL parse-connection-string: ${failures} 项断言未过`)
  process.exit(1)
}
console.log('RL-PROBE PASS parse-connection-string: 往返/恒等/域名形态 + 11 项整串拒绝 + IPv6 取舍 全部通过')
