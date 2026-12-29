import { check, checkEq, read, finish } from './_assert.mjs'

// C-DOCS-1：ADR-0190 白名单⑥同族登记静态存在性（移动端升级触发改位后退避重连，⑨ 条目）。
// 纯读扫描，无副作用，幂等。断言三件事：
// ① decisions.md ADR-0190 段含 ⑨ 条目（关键参数字面：1s/8s、仅升级触发会话态、收终归人）；
// ② AGENTS.md「时间阈值判死/等待机制禁令」白名单清单同批条目在位；
// ③ 两处参数字面一致（同短语逐字在场，无 1s/8s 漂移），且与代码事实源常量数值对应。

const TITLE = '移动端升级触发改位后的断线退避重连'
const PARAMS = '1s 起步倍增 8s 封顶'
const SCOPE = '仅升级触发会话态生效'
const EXIT_OWNER = '收终归人'

const decisions = read('docs/adr/decisions.md')
const agents = read('AGENTS.md')

// ① decisions.md：⑨ 条目在场（ADR-0190 例外登记形态），关键参数字面在条目段内
check('decisions.md 含 ⑨ 条目标题（⑨：' + TITLE + '）', decisions.includes(`⑨：${TITLE}`))
const dStart = decisions.indexOf(`⑨：${TITLE}`)
checkEq('decisions.md ⑨ 条目唯一（无重复登记）', decisions.split(`⑨：${TITLE}`).length - 1, 1)
const dEnd = decisions.indexOf('### ADR-0191', dStart)
check('decisions.md ⑨ 条目段可定位（ADR-0190 段内、ADR-0191 之前）', dStart >= 0 && dEnd > dStart)
const dSeg = dEnd > dStart ? decisions.slice(dStart, dEnd) : ''
for (const [label, literal] of [
  ['参数字面', PARAMS],
  ['生效域字面', SCOPE],
  ['收终字面', EXIT_OWNER],
  ['退出条件字面', '改位清位'],
  ['退出条件字面', 'connected 到达'],
  ['无判死字面', '循环无超时上限'],
  ['同族论据字面', '远程互连会话保活同族'],
  ['退役条件字面', '升级链不再需要客户端自动恢复'],
]) {
  check(`decisions.md ⑨ 条目段含${label}：${literal}`, dSeg.includes(literal))
}

// ② AGENTS.md：白名单清单段同批条目在位，编号顺延（⑧ 之后）
check('AGENTS.md 白名单含 ⑨ 条目（⑨ ' + TITLE + '）', agents.includes(`⑨ ${TITLE}`))
const aStart = agents.indexOf(`⑨ ${TITLE}`)
checkEq('AGENTS.md ⑨ 条目唯一（无重复登记）', agents.split(`⑨ ${TITLE}`).length - 1, 1)
check('AGENTS.md 编号顺延正确（⑧ 在 ⑨ 之前）', aStart > agents.indexOf('⑧ LLM 流式输出速率判卡'))
const aEnd = agents.indexOf('新增任何时间决策代码前先对照本白名单', aStart)
check('AGENTS.md ⑨ 条目段可定位（白名单清单段尾句之前）', aStart >= 0 && aEnd > aStart)
const aSeg = aEnd > aStart ? agents.slice(aStart, aEnd) : ''
for (const [label, literal] of [
  ['参数字面', PARAMS],
  ['生效域字面', SCOPE],
  ['收终字面', EXIT_OWNER],
  ['退出条件字面', '改位清位'],
  ['退出条件字面', 'connected 到达'],
  ['无判死字面', '循环无超时上限'],
  ['同族论据字面', '远程互连会话保活同族'],
  ['退役条件字面', '升级链不再需要客户端自动恢复'],
]) {
  check(`AGENTS.md ⑨ 条目段含${label}：${literal}`, aSeg.includes(literal))
}

// ③ 参数字面一致性：两处同短语逐字在场 + 数值链（文档 1s/8s ↔ 代码常量 1000/8000ms）
checkEq('两处参数字面一致（同短语逐字在场，无漂移）', aSeg.includes(PARAMS) && dSeg.includes(PARAMS), true)

const reconnectSource = read('packages/mobile-renderer/src/shell/upgrade-reconnect.ts')
const baseMs = Number(reconnectSource.match(/RECONNECT_BASE_DELAY_MS = ([\d_]+)/)?.[1]?.replaceAll('_', ''))
const maxMs = Number(reconnectSource.match(/RECONNECT_MAX_DELAY_MS = ([\d_]+)/)?.[1]?.replaceAll('_', ''))
checkEq('事实源起步常量 = 1s（1000ms）', baseMs, 1000)
checkEq('事实源封顶常量 = 8s（8000ms）', maxMs, 8000)

// 参数同族先例（remote-link controller）：两处常量数值相等
const controllerSource = read('apps/electron/main/remote-link/controller.ts')
const rlBase = Number(controllerSource.match(/RECONNECT_BASE_DELAY_MS = ([\d_]+)/)?.[1]?.replaceAll('_', ''))
const rlMax = Number(controllerSource.match(/RECONNECT_MAX_DELAY_MS = ([\d_]+)/)?.[1]?.replaceAll('_', ''))
checkEq('参数同族（remote-link controller 起步常量同值）', rlBase, baseMs)
checkEq('参数同族（remote-link controller 封顶常量同值）', rlMax, maxMs)

finish()
process.exit(0)
