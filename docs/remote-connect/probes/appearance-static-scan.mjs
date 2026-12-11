/**
 * 外观静态扫描探针（acceptance case B6，轻量：基准取值对组件源码的静态比对）。
 *
 * 基准 = docs/remote-connect/baseline/taiji-remote-connect-prototype.html（七屏交互原型）。
 * 断言 = 原型关键选择器的样式值 / 结构在对应 Vue 组件源码中有对应实现（子串比对）——
 * 不量像素，只锁「原型定义的外观语言被组件沿用」。判定读文件事实，不跑渲染。
 * 运行：node --import tsx docs/remote-connect/probes/appearance-static-scan.mjs（cwd = 任务仓根）
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = process.cwd()
const read = (p) => readFileSync(join(REPO_ROOT, p), 'utf-8')
const baseline = read('docs/remote-connect/baseline/taiji-remote-connect-prototype.html')

let failures = 0
// 断言行：[说明, 基准内应存在的锚（选择器或文案）, 实现源文件, 实现内应存在的锚子串]
// 锚 = 契约性内容（文案 / 结构 testid / 关键类），不用基准私有的内部 CSS 类名——
// 实现按项目真实 token 类名落样式，外观逐值核对由人工验收点承担（design.md 目标13-15）。
const checks = [
  ['第 1 屏 空态 CTA（虚线框 + 文案）', '.empty-cta', 'packages/renderer/src/components/remote-link/RemoteHostGroup.vue', ['连接远程主机', 'dashed']],
  ['第 5 屏 连接状态条（状态点 + 重连提示）', '.connbar', 'packages/renderer/src/components/remote-link/RemoteLinkStatusBar.vue', ['remote-link-status-reconnecting', 'rounded-full']],
  ['第 5 屏 主机面板弹层（信息 / 管理 / 断开）', '断开连接', 'packages/renderer/src/components/remote-link/RemoteLinkStatusBar.vue', ['断开连接']],
  ['第 2 屏 连接对话框两字段（原型 id in-addr/in-tok → 实现 for= remote-link-*）', 'in-addr', 'packages/renderer/src/components/remote-link/RemoteLinkDialog.vue', ['for="remote-link-addr"', 'for="remote-link-token"', 'data-testid="remote-link-paste"']],
  ['第 3 屏 四步进度文案', "['解析主机地址'", 'packages/ui/src/locale/zh-CN/settings.ts', ['解析主机地址', '建立 WebSocket 连接', '验证访问令牌', '读取主机信息']],
  ['第 3 屏 进度步骤结构（每相位一行）', 'class="step"', 'packages/renderer/src/components/remote-link/RemoteLinkDialog.vue', ['remote-link-steps', 'remote-link-step-']],
  ['第 3 屏 主机身份确认（协议兼容 chip）', '协议', 'packages/renderer/src/components/remote-link/RemoteLinkDialog.vue', ['hostInfo']],
  ['第 4 屏 错误态（分类文案 + 保留输入）', '.errcard', 'packages/renderer/src/components/remote-link/RemoteLinkDialog.vue', ['addrError', 'tokenError', 'failure']],
  ['第 6 屏 设置页安全警示（持令牌警示；M2 后页尾警示由 RemoteConnectionPage/footerWarning 承载，文案键在 ui locale）', '完全控制权', 'packages/ui/src/locale/zh-CN/settings.ts', ['footerWarning', '持令牌等于完全控制']],
  ['设置导航「新增」小标', '新增', 'packages/renderer/src/components/settings/SettingsModal.vue', ['NEW_SECTION_KEYS']],
]

for (const [label, baselineNeedle, file, needles] of checks) {
  if (!baseline.includes(baselineNeedle)) {
    failures += 1
    console.error(`  ✗ 基准缺锚：${label}（未找到 ${baselineNeedle}）`)
    continue
  }
  let source
  try {
    source = read(file)
  } catch {
    failures += 1
    console.error(`  ✗ 组件源文件缺失：${file}`)
    continue
  }
  for (const needle of needles) {
    if (!source.includes(needle)) {
      failures += 1
      console.error(`  ✗ ${label} → ${file} 缺实现锚「${needle}」`)
    }
  }
}

if (failures > 0) {
  console.error(`RL-PROBE FAIL appearance-static-scan: ${failures} 项未过`)
  process.exit(1)
}
console.log('RL-PROBE PASS appearance-static-scan: 10 组原型锚 × 组件实现锚全部对上（baseline=docs/remote-connect/baseline/taiji-remote-connect-prototype.html）')
