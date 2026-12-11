#!/usr/bin/env node
/**
 * per-worktree dev 实例装配器（多 agent 多 worktree 并行 dev 互不干扰的唯一入口）。
 *
 * 背景（C-dev-01）：单机多 AI agent 在多个 worktree 各自验收时，旧链所有实例共享
 * 同一数据目录 + 固定端口（Vite 1420 / CDP 9222 / runtime offset 100），
 * 互写同一会话库导致验收证据无法绑定 worktree（2026-09-12 H3 Gate B 归因困境成因之一），
 * 且第二个实例 Vite 端口被占后 Electron 仍加载旧实例的 1420 = 静默跑旧代码。
 *
 * 职责（装配后 spawn 原 concurrently 链，不改各部分自身逻辑）：
 *   1. 从 worktree 名 hash 稳定派生端口（同 worktree 重启不变，CDP 连接/日志可复现）：
 *      - TAIJI_VITE_PORT            1420 + hash%300
 *      - TAIJI_CDP_PORT             9222 + hash%300
 *      - TAIJI_AGENT_PORT_OFFSET    100 + (hash%40)*10（runtime 端口段 = 3210+offset 起
 *        10 个，offset 步进 10 保证实例段不重叠；打包版 offset=0 天然避开）
 *   2. 数据目录 ~/.taiji-dev/instances/<worktree>/，首次从只读模板
 *      ~/.taiji-dev.template/ 复制（模板只含配置部分，运行时状态见 EXCLUDES）；
 *      Electron userData / 单实例锁从 TAIJI_AGENT_DATA_DIR 派生（main.ts），自动隔离。
 *   3. 透传 TAIJI_DEV_BACKGROUND=1（外部设置时 window-factory 走 showInactive 不抢前台焦点，
 *      AI agent 真机验收必须带——见 browser-automation skill 对策 2）。
 *   4. 启动前 vite 端口预检（portListeners，一次性事实查询非轮询）：派生端口被外来进程
 *      占用即 fail-fast 报占用者 PID/命令行——strictPort 的 vite 会静默退出 + waitForVite
 *      直通，不拦截则 Electron 静默加载占用者页面（2026-12-04 pinst 19 跑 3 撞实证）。
 *
 * 判定逻辑（hash 派生 / env 装配 / 模板过滤 / ensureInstanceDir）在 dev-instance-lib.mjs
 * 可测纯函数层（MF-8），本文件只保留参数解析 / 真实 fs / process 编排。
 *
 * 用法：
 *   pnpm dev                          装配并启动（package.json dev 的入口）
 *   node scripts/dev-instance.mjs --print          只打印派生参数不启动（探测/验证）
 *   node scripts/dev-instance.mjs --fresh          删除本实例目录后从模板重建（验收要干净环境时）
 *   node scripts/dev-instance.mjs --data-dir <path>  实验用独立数据目录（值域 = ~/.taiji-dev/
 *                                                  <suffix>，见 dev-instance-lib resolveCustomDataDir）。
 *                                                  隔离并行验收互不踩（基线采集/mock 实例/多实验并行），
 *                                                  取代「临时改 main.ts dataDir + 用完 revert」的实验
 *                                                  通道；树内值经 main.ts dev 解析（resolveDevDataDir
 *                                                  树内采信）直接生效。
 *   node scripts/dev-instance.mjs init-template [--force]   从现有 ~/.taiji-dev 生成只读模板
 *   node scripts/dev-instance.mjs init-template --seed-from <旧模板路径>
 *                                                  数据目录改名一次性种子（taiji-full-rename R3）：
 *                                                  按白名单从旧模板复制生成新模板（EXCLUDES
 *                                                  挡旧 sessions/日志/调度数据，非数据迁移）
 *   TAIJI_DEV_INSTANCE_NAME=foo pnpm dev             显式指定实例名（默认 = worktree 目录名）
 *
 * 模板预置默认模型 xiaomi-token-plan-cn/mimo-v2.6-flash（快速测试模型，本仓等价性测试
 * pi-fixture.ts 同款）——每个实例副本天生默认用它，GUI 派发不再吃慢模型。
 */

import { spawn, spawnSync, execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEV_DATA_PARENT,
  PARENT_DEATH_PROBE_SOURCE,
  TEMPLATE_DIR,
  TEMPLATE_TOP_DIRS,
  TEMPLATE_TOP_FILES,
  buildDevEnv,
  copyTreeFiltered,
  deriveParams,
  ensureInstanceDir,
  piStageVersionMismatch,
  portListeners,
  resolveCustomDataDir,
  vitePortOccupiedMessage,
} from './dev-instance-lib.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(__dirname, '..') // apps/electron
const REPO_ROOT = path.resolve(APP_ROOT, '..', '..')

const DEFAULT_MODEL_PROVIDER = 'xiaomi-token-plan-cn'
const DEFAULT_MODEL_ID = 'mimo-v2.6-flash'

/** worktree 名：git toplevel 的 basename（bare repo + worktree 模式下即 worktree 目录名） */
function resolveInstanceName(cliName) {
  if (cliName) return cliName
  if (process.env.TAIJI_DEV_INSTANCE_NAME) return process.env.TAIJI_DEV_INSTANCE_NAME
  try {
    const top = execSync('git rev-parse --show-toplevel', { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
    return path.basename(top)
  } catch {
    return path.basename(REPO_ROOT)
  }
}

// ── 模板管理 ──────────────────────────────────────────────────────

/** 从现有 ~/.taiji-dev 生成只读模板（配置部分白名单 + 预置快速默认模型）；
 *  --seed-from <旧模板路径> 时改从旧数据目录名的模板种子（白名单复制语义不变，
 *  TEMPLATE_DIR_EXCLUDES 挡旧 sessions/日志/调度数据——非数据迁移，见 R3）。 */
function initTemplate(force, seedFrom) {
  const seedSource = seedFrom ?? DEV_DATA_PARENT
  if (fs.existsSync(TEMPLATE_DIR)) {
    if (!force) {
      console.error(`[dev-instance] 模板已存在: ${TEMPLATE_DIR}（重建加 --force）`)
      process.exit(1)
    }
    fs.rmSync(TEMPLATE_DIR, { recursive: true, force: true })
  }
  if (!fs.existsSync(seedSource)) {
    console.error(`[dev-instance] 源目录不存在: ${seedSource}\n` +
      `先手动跑一次 dev 生成初始配置（pnpm --filter @taiji/electron dev:vite 等任一即可），再 init-template；` +
      (seedFrom
        ? `或核对 --seed-from 指向的旧模板路径是否正确`
        : `或从改名前旧模板一次性种子：node scripts/dev-instance.mjs init-template --seed-from <旧模板路径>`))
    process.exit(1)
  }
  fs.mkdirSync(TEMPLATE_DIR, { recursive: true })
  for (const f of TEMPLATE_TOP_FILES) {
    const src = path.join(seedSource, f)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(TEMPLATE_DIR, f))
  }
  for (const d of TEMPLATE_TOP_DIRS) {
    const src = path.join(seedSource, d)
    if (fs.existsSync(src)) copyTreeFiltered(src, path.join(TEMPLATE_DIR, d))
  }
  presetDefaultModel(path.join(TEMPLATE_DIR, 'agent', 'settings.json'))
  console.log(`[dev-instance] ✅ 模板就绪: ${TEMPLATE_DIR}` +
    (seedFrom ? `（种子源: ${seedSource}）` : '') +
    `\n    默认模型预置: ${DEFAULT_MODEL_PROVIDER}/${DEFAULT_MODEL_ID}` +
    `\n    模板是只读源，勿直接修改；调整配置后删模板重建（init-template --force）`)
}

/** settings.json 预置默认模型（缺文件则创建最小骨架） */
function presetDefaultModel(settingsPath) {
  let settings = {}
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  } catch {
    settings = {}
  }
  settings.defaultProvider = DEFAULT_MODEL_PROVIDER
  settings.defaultModel = DEFAULT_MODEL_ID
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n')
}

// ── 装配 & 启动 ───────────────────────────────────────────────────

function printBanner(p, env) {
  console.log(`
┌─ dev 实例装配 ─────────────────────────────────────────
│  worktree/实例:  ${p.name}
│  数据目录:       ${p.dataDir}
│  Vite:           http://localhost:${p.vitePort}
│  CDP:            http://localhost:${p.cdpPort}
│  runtime 端口段:  ${3210 + p.portOffset}-${3210 + p.portOffset + 9} (offset=${p.portOffset})
│  后台模式:       ${env.TAIJI_DEV_BACKGROUND === '1' ? '是（showInactive，不抢焦点）' : '否（前台；AI 验收请 TAIJI_DEV_BACKGROUND=1 pnpm dev）'}
└───────────────────────────────────────────────────────`)
}

/** dev 前置链（[F7] 恒重建 staged 引擎副本；prepare-builtin-plugins / electron-ensure 同批）。 */
function runPreSteps(env) {
  // [F7] 前置链保持原 dev script 语义：bundle-extensions 恒重建 staged 引擎副本。
  // prepare-builtin-plugins 同理恒重建：builtin 插件产物 index.js 是 gitignored 构建产物，
  // 而 dev 态 supervisor 按 --builtin-plugins-dir 扫 repo 根 resources/plugins——
  // 产物缺失 = 插件不被扫到（dev 装载链缺口，与 bundle-extensions 同动机的 fail-fast 前置）
  const pre = [
    ['bash', [path.join(REPO_ROOT, 'scripts', 'prepare-builtin-plugins.sh')]],
    ['node', [path.join(REPO_ROOT, 'scripts', 'bundle-extensions.mjs')]],
    ['node', [path.join(APP_ROOT, 'scripts', 'electron-ensure.mjs')]],
  ]
  for (const [cmd, args] of pre) {
    const r = spawnSync(cmd, args, { stdio: 'inherit', env })
    if (r.status !== 0) {
      console.error(`[dev-instance] 前置步骤失败: ${cmd} ${args.join(' ')} (exit ${r.status})`)
      process.exit(r.status ?? 1)
    }
  }
}

/** 信号转发器构造：首次 SIGTERM 给子树进程组（优雅链），再按升级 SIGKILL 保住强杀能力。 */
function makeSignalForwarder(childPid) {
  let forwarded = false
  return () => {
    try {
      process.kill(-childPid, forwarded ? 'SIGKILL' : 'SIGTERM')
    } catch {
      // 组已不存在（子树已退出）——等 child 'exit' 收尾即可
    }
    forwarded = true
  }
}

/** 托管信号后子进程 exit 的收尾：先摘 handler 再重抛——恢复默认处置，信号语义对外层脚本不变。 */
function relayExitAfterForwarding(forwardSignals, forward) {
  return (code, signal) => {
    for (const sig of forwardSignals) process.off(sig, forward)
    if (signal) process.kill(process.pid, signal)
    else process.exit(code ?? 0)
  }
}

/** Unix 信号转发装配：SIGINT/SIGHUP/SIGTERM → 子树进程组（detached 进程组，孤儿 shell 加固②）。 */
function installUnixSignalForwarding(child) {
  const forwardSignals = ['SIGINT', 'SIGHUP', 'SIGTERM']
  const forward = makeSignalForwarder(child.pid)
  for (const sig of forwardSignals) process.on(sig, forward)
  // 托管信号后，子进程 exit 的信号重抛必须先摘 handler 再重抛：handler 在位时
  // process.kill(self, sig) 只触发回调不再终止进程（默认处置已被取代），dev-instance
  // 会在子树退出后挂住不退。摘除后重抛恢复默认处置，信号语义（被何种信号杀死）
  // 对外层脚本（pnpm）保持与旧实现一致。
  child.on('exit', relayExitAfterForwarding(forwardSignals, forward))
}

/** 非 Unix（Windows）形态：无进程组转发，子进程 exit 直接收尾。 */
function relayChildExit(child) {
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    else process.exit(code ?? 0)
  })
}

/**
 * 父死探针（孤儿 shell 加固③，dmg-r1-7 裁决重写：5s ppid 轮询 watchdog 退役，正面解决）。
 *
 * 根因链（为什么发起方异常死亡会让 dev 树挂夜，2026-12-08 三棵树挂 23h 实证）：
 *  1. Unix 父进程死亡默认不给子进程发任何信号——只发生过继（收养给 launchd），不通知；
 *     macOS 无 Linux 的 PDEATHSIG，内核不提供父死事件；
 *  2. 本装配器刻意把 dev 子树 detached 成独立进程组（上方加固②的优雅退出链需要信号
 *     编排的独立组）——生命周期与发起方解耦是设计使然，不回退；
 *  3. 于是「发起方异常死亡（SIGKILL/崩溃，无任何信号）」时 detached 组无人认领。
 * 旧 watchdog 用 5s 轮询 ppid 模拟「父死事件」，是 ADR-0190 丁类禁令的轮询形态；
 * 正面解 = 用内核既有事件通道（parent-death pipe）重建生命周期绑定，见下方探针。
 */
/**
 * Unix 形态装配父死探针：spawn 探针子进程（阻塞读 stdin），写端只由装配器持有。
 * 装配器**任何形式的死亡**（SIGKILL / 崩溃 / 正常退出链收尾）内核都会关闭其 fd，探针
 * 随即收到 stdin EOF 事件（零轮询、零定时器，ADR-0122 事实驱动 + ADR-0190 事件驱动
 * 保留形态）→ 向 dev 子树进程组发 SIGTERM，走既有优雅退出链（与信号转发器第一跳
 * 同语义）。非 Unix（无进程组 kill 语义）不装配。
 * 覆盖面说明：装配器才是树的管理者——管理者死亡才是需要接管的准确事件；装配器存活
 * 但失去上级（pnpm 死）时信号转发链仍在位，树有人管，无需接管。
 * 正常退出语义：优雅链收尾装配器 process.exit → fd 关闭 → 探针收 EOF → kill(-pgid)
 * 组已不存在（ESRCH 被 catch 吞掉）→ 探针自行退出，无常驻残留。
 */
function installParentDeathProbe(childPid) {
  try {
    const probe = spawn(process.execPath, ['-e', PARENT_DEATH_PROBE_SOURCE, String(childPid)], {
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: true,
    })
    probe.unref()
    // 装配器持有写端（probe.stdin）即完成全部装配：存活 = 通道开；死亡（含正常 exit）
    // = 内核关 fd = 探针收 EOF。不 end 不写、不挂事件回流。
    return probe
  } catch (e) {
    console.error(`[dev-instance] 父死探针装配失败（孤儿树兜底降级为人工清理）: ${e?.message ?? e}`)
    return null
  }
}

function launch(env) {
  runPreSteps(env)
  // Ctrl+C → SIGTERM 转译（孤儿 shell 加固②）：concurrently 子树 detached 成独立进程组，
  // 终端 Ctrl+C 的 SIGINT 只达本装配器，由下方 handler 向子树进程组转发 SIGTERM——
  // 链路经 electron main 的 SIGTERM handler → app.quit() → before-quit 优雅链
  // （runtime stop → destroyAll pi → pi 自身 handler 清 tracked shell），而非各进程
  // 直接收 SIGINT 暴死（pi 无优雅清理型 SIGINT handler——挂起窗口仅注册 ignoreSigint，
  // 见 docs/pi-semantics.json 登记，暴死会留下无人认领的 shell 孤儿）。
  // 前置 spawnSync 步骤期间不装 handler（runPreSteps 内）：Ctrl+C 保持默认行为
  // （整组死，不出现"前置步骤被跳过继续跑下一动作"的错位）。
  const isUnix = process.platform !== 'win32'
  const child = spawn('pnpm', ['exec', 'concurrently', 'pnpm run dev:vite', 'pnpm run dev:electron'], {
    cwd: APP_ROOT,
    stdio: 'inherit',
    env,
    detached: isUnix,
  })
  if (isUnix && child.pid) {
    installUnixSignalForwarding(child)
    installParentDeathProbe(child.pid)
  } else {
    relayChildExit(child)
  }
}

// ── CLI ───────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
const hasFlag = (f) => argv.includes(f)
const nameIdx = argv.indexOf('--name')
const cliName = nameIdx !== -1 ? argv[nameIdx + 1] : undefined

if (argv[0] === 'init-template') {
  const seedIdx = argv.indexOf('--seed-from')
  const seedFrom = seedIdx !== -1 ? argv[seedIdx + 1] : undefined
  if (seedIdx !== -1 && !seedFrom) {
    console.error('[dev-instance] --seed-from 需要显式路径参数（指向改名前旧模板目录）')
    process.exit(1)
  }
  initTemplate(hasFlag('--force'), seedFrom)
} else {
  const p = deriveParams(resolveInstanceName(cliName))
  // --data-dir 实验数据目录：必须在 buildDevEnv 之前解析覆盖——env 在 buildDevEnv 内
  // 固化 TAIJI_AGENT_DATA_DIR = p.dataDir，后改 p 不生效。值域校验失败 = 响亮退出并给
  // 恢复指引（resolveCustomDataDir：树内严格子路径、拒保留目录防 --fresh 误删）；
  // 树内值经 main.ts dev 解析（resolveDevDataDir 树内采信）直接生效，无需装配标记。
  const dataDirIdx = argv.indexOf('--data-dir')
  if (dataDirIdx !== -1) {
    const cliDataDir = argv[dataDirIdx + 1]
    try {
      p.dataDir = resolveCustomDataDir(cliDataDir)
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e))
      process.exit(1)
    }
  }
  const env = buildDevEnv(p)
  // dev 装配 spawn 的 electron cwd = apps/electron（下方 launch 的 cwd: APP_ROOT），
  // main 侧 local-file 白名单按 cwd/appPath 构造命中不了 worktree 根下的用户文件
  // （对话流 <img src="docs/..."> 相对路径解析出的绝对路径会被 403）。显式注入项目根，
  // main 侧仅 dev 态消费（打包态 env 不会被装配器注入且调用侧双重防泄漏），
  // 供 local-file 图片预览恢复「项目根」语义。
  env.TAIJI_DEV_PROJECT_ROOT = REPO_ROOT
  if (hasFlag('--mock')) {
    env.VITE_MOCK = 'true'
    env.TAIJI_MOCK = '1'
  }
  // resources/pi stage 版本拦截（dev spawn 链优先 resources/pi，stage 落后于声明 = pi 启动
  // 即退——2026-10-06 pi 1.0.0 merge 后 symlink 仍钉 0.84.4 实测；--print 探测同样拦截：
  // 实例不可用就应暴露，不发假端口）。stage 不存在（CI/未 prepare）跳过——find-pi-executable
  // 回落 PATH 链；package.json 不可解析不拦启动（check-pi-sync S8 对该形态有独立呈报）。
  const stagePkgPath = path.join(APP_ROOT, 'resources', 'pi', 'package.json')
  if (fs.existsSync(stagePkgPath)) {
    try {
      const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8'))
      const declared =
        rootPkg.dependencies?.['@earendil-works/pi-coding-agent'] ??
        rootPkg.devDependencies?.['@earendil-works/pi-coding-agent']
      const stageVersion = JSON.parse(fs.readFileSync(stagePkgPath, 'utf-8')).version
      const mismatch = piStageVersionMismatch(declared, stageVersion)
      if (mismatch) {
        console.error(mismatch)
        process.exit(1)
      }
    } catch {
      // 解析失败不拦 dev 启动：声明缺失 / stage package.json 损坏由 check-pi-sync S8 呈报
    }
  }
  ensureInstanceDir(p, hasFlag('--fresh'), {
    fail: (msg) => { console.error(msg); process.exit(1) },
  })
  printBanner(p, env)
  if (hasFlag('--print')) process.exit(0)
  // vite 端口预检（--print 探测路不拦：探测/doctor 依赖它对在跑实例保持可用）；
  // 判定逻辑在 lib 层（portListeners/vitePortOccupiedMessage），此处只做退出编排。
  const listeners = portListeners(p.vitePort)
  if (listeners.length > 0) {
    console.error(vitePortOccupiedMessage(p.vitePort, listeners))
    process.exit(1)
  }
  launch(env)
}
