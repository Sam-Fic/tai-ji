/**
 * 静态边界探针（acceptance case B8，轻量：目标 18 的阴性边界静态断言；M2 后同步到
 * 10 方法桥面与 remote-connection 新组件——B-01 修复）。
 *
 * 断言四件（读文件事实）：CSP 指令原值未放宽；分支未改 packages/renderer/index.html；
 * renderer 远程连接源码不发起出站 WebSocket（只连 localhost 由 core 统一承载）；
 * preload 暴露的 rl 方法面恰为 10 个（token 永不出 main 的桥面收窄锚；M2 增
 * rlDiscover / rlOnDiscoverResult 后 8→10）。
 * 运行：node --import tsx docs/remote-connect/probes/static-boundary.mjs（cwd = 任务仓根）
 */
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'

const REPO_ROOT = process.cwd()
const read = (p) => readFileSync(join(REPO_ROOT, p), 'utf-8')

let failures = 0
const ok = (label, cond) => {
  if (!cond) {
    failures += 1
    console.error(`  ✗ ${label}`)
  }
}

// 1) CSP 零改动：connect-src 仍只放行同源与 localhost WS
const csp = read('packages/renderer/index.html')
ok('CSP connect-src 仍为 \'self\' ws://localhost:*（未放宽）', csp.includes("connect-src 'self' ws://localhost:*"))

// 2) 分支未改 packages/renderer/index.html（基线 diff；dev-0.13.8 本地不存在，用 remote ref）
const changed = execSync('git diff --name-only github/dev-0.13.8...HEAD', { cwd: REPO_ROOT, encoding: 'utf-8' })
ok('分支未改 packages/renderer/index.html（CSP 零改动的 diff 面）', !changed.split('\n').includes('packages/renderer/index.html'))

// 3) renderer 远程连接源码不发起出站 WS（new WebSocket 只允许出现在 main / core / 移动侧）。
// M2 后清单含 remote-connection 新组件（settings/remote-connection/ 四件，B-01 补登）
const rendererFiles = [
  'packages/renderer/src/components/remote-link/RemoteLinkDialog.vue',
  'packages/renderer/src/components/remote-link/RemoteLinkStatusBar.vue',
  'packages/renderer/src/components/remote-link/RemoteHostGroup.vue',
  'packages/renderer/src/components/settings/remote-connection/RemoteConnectionPage.vue',
  'packages/renderer/src/components/settings/remote-connection/ServerSection.vue',
  'packages/renderer/src/components/settings/remote-connection/ClientSection.vue',
  'packages/renderer/src/components/settings/remote-connection/ConnectionEntrySection.vue',
  'packages/renderer/src/stores/remote-link.ts',
  'packages/renderer/src/composables/useRemoteLink.ts',
  'packages/renderer/src/lib/ipc.ts',
]
const outbound = rendererFiles
  .map((p) => ({ p, text: read(p) }))
  .filter(({ text }) => /new\s+WebSocket\s*\(/.test(text) || /ws:\/\//.test(text.replace(/\/\/[^\n]*ws:\/\//g, '')))
ok('renderer 远程连接源码无出站 WS 字面量', outbound.length === 0)

// 4) preload 的 rl 方法面恰为 10 个（收窄锚：多暴露 = 桥面漂移；M2 +2 discover）
const preload = read('apps/electron/preload/preload.ts')
const rlMethods = ['rlGetStatus', 'rlOnStatusUpdated', 'rlConnect', 'rlDisconnect', 'rlRestartRuntime', 'rlDiscover', 'rlOnDiscoverResult', 'rlHostsList', 'rlHostsSave', 'rlHostsRemove']
for (const m of rlMethods) ok(`preload 暴露 ${m}`, preload.includes(m))
const extraRl = preload.match(/\brl[A-Z]\w*/g)?.filter((m) => !rlMethods.includes(m)) ?? []
ok('preload 无 10 个之外的 rl* 方法', extraRl.length === 0)

if (failures > 0) {
  console.error(`RL-PROBE FAIL static-boundary: ${failures} 项未过`)
  process.exit(1)
}
console.log('RL-PROBE PASS static-boundary: CSP 未放宽 / 分支未触 index.html / renderer 无出站 WS / preload 方法面 10 个')
