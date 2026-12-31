#!/usr/bin/env node
//
// runner 的 Bun 运行时兼容门禁（设计 R1 / 多引擎退役 D1 的 Bun 宿主验证）。
//
// 背景：pi 打包宿主是 Bun 编译的 pi-<plat>-<arch> 二进制，runner（subagent-core
// src/execution/pi/**）在该 Bun 进程内运行。node 趟单测只证明 node 宿主形态；
// Bun 下 worker_threads / stdio / kill 信号 / stdin EPIPE 行为与 Node 存在差异面，
// 需要两层独立覆盖（现有 check-bun-driver.mjs 只覆盖 zcode-session-source 的
// bun:sqlite 驱动路径，不触 runner）：
//
//   层 1  Bun 下跑 runner 的 mock 型单测（vitest.bun.config.ts，pool=forks——
//         Bun 1.3.x worker_threads 的 stdout 非 Node 流，threads 池直接崩）。
//         fs-pool 门控开启（TAIJI_TEST_INTEGRATION=1），runner 核心用例
//         （spawn-runner / pi-invocation / prompt-ack，mkdtemp 真文件探测）
//         与 check-bun-driver.mjs 的现行门控形态同构。
//
//   层 2  Bun 进程内真 spawn 探针：临时探针文件（os.tmpdir() 自建自删）由 bun
//         直接执行，import runner 真实源码（Bun 原生跑 .ts），经 getPiInvocation
//         分支 1（bun execPath + cli.js 复现形态）真 spawn 假 pi 子进程，覆盖：
//           ① spawn（三 pipe / detached:false）→ get_state 握手 → prompt 写入
//           ② ndjson 流式解析（中文多字节跨 chunk 切分 / 大行 / 逐事件投递）
//           ③ cancel/kill 链（runner-port cancel → SIGKILL → run resolve → 注销）
//           ④ 宿主 stdin EOF → 子进程自退 → run 必达 resolve（不挂死）
//           ⑤ 对已退出子进程 stdin.write 的行为差异实测（EPIPE 形态不崩探针进程）
//           ⑥ process.kill 负 pid 支持度实测（runner 不用负 pid，仅记录探针结论）
//         全程事件驱动断言（await 具体协议消息 / exit / run promise），无 sleep 轮询；
//         外层对 bun 子进程的 timeout 是测试 harness 防卡死兜底
//         （ADR-0190 白名单⑤测试断言语义超时），生产 runner 代码零墙钟超时。
//
// 结果：任一层失败 exit 非 0。bun 缺失 fail-open（同 check-bun-driver.mjs：
// 本地开发者可无 bun，bun 趟由 CI 承担）；--require-bun（CI 用）把缺失翻转为红。

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = join(SCRIPT_DIR, '..')
const CORE_PKG_DIR = join(ROOT, 'packages', 'subagent-core')
const RUNNER_SRC = join(CORE_PKG_SRC(), 'execution', 'pi')

function CORE_PKG_SRC() {
  return join(ROOT, 'packages', 'subagent-core', 'src')
}

const REQUIRE_BUN = process.argv.includes('--require-bun')

// 与 worktree-manager.ts stripGitRepoEnv 同源名单：pre-commit hook 注入 GIT_DIR/GIT_INDEX_FILE
// 时若漏剥，bun 门禁内的 git fixture 会重定向写进宿主真实仓库。
const GIT_REPO_REDIRECT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
])

function stripGitRedirectEnv(env) {
  const out = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (
      GIT_REPO_REDIRECT_ENV_KEYS.has(key) ||
      key.startsWith('GIT_CONFIG_KEY_') ||
      key.startsWith('GIT_CONFIG_VALUE_')
    ) continue
    out[key] = value
  }
  return out
}
// 外层兜底（白名单⑤）：仅防 bun/vitest 卡死，正常跑完远小于该值。
const LAYER1_TIMEOUT_MS = 600_000
const PROBE_TIMEOUT_MS = 60_000

function resolveBun() {
  const probe = (cmd) => {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf-8' })
    return r.status === 0 ? { cmd, version: r.stdout.trim() } : null
  }
  return probe('bun') ?? probe(join(homedir(), '.bun', 'bin', 'bun'))
}

const bun = resolveBun()
if (bun === null) {
  const msg =
    '[FIX] 本机未检测到 bun（PATH 与 ~/.bun/bin 均无）——runner 的 Bun 宿主兼容' +
    '路径本机不覆盖（打包 pi 宿主是 Bun 编译二进制，runner 在其进程内运行）。' +
    '安装：curl -fsSL https://bun.sh/install | bash（或 brew install oven-sh/bun/bun）；' +
    '安装后重试。本机无 bun 时本检查放行，bun 趟由 CI 承担（ci.yml invariants）。'
  if (REQUIRE_BUN) {
    console.error('[bun-runner] FAIL：--require-bun 模式下 bun 缺失不允许放行')
    console.error(msg)
    process.exit(1)
  }
  console.log('[bun-runner] SKIP（fail-open，仅限 bun 缺失场景）')
  console.log(msg)
  process.exit(0)
}

console.log('[bun-runner] bun ' + bun.version + ' · 两层覆盖：① execution mock 单测（forks 池）② 进程内真 spawn 探针')

// ============================================================================
// 层 1：Bun 下跑 src/execution/** 单测（vitest.bun.config.ts）
// ============================================================================

console.log('[bun-runner] 层 1：bun x --bun vitest run --config vitest.bun.config.ts（TAIJI_TEST_INTEGRATION=1）')
const layer1 = spawnSync(
  bun.cmd,
  ['x', '--bun', '--no-install', 'vitest', 'run', '--config', 'vitest.bun.config.ts'],
  {
    cwd: CORE_PKG_DIR,
    stdio: 'inherit',
    timeout: LAYER1_TIMEOUT_MS,
    // 门控开启：fs-pool 文件（spawn-runner / pi-invocation / prompt-ack 等 runner
    // 核心用例）在 bun 趟真跑——与 check-bun-driver.mjs 的现行门控形态同构。
    env: { ...stripGitRedirectEnv(process.env), TAIJI_TEST_INTEGRATION: '1' },
  },
)
if (layer1.status !== 0 || layer1.error !== undefined) {
  console.error('[bun-runner] FAIL：层 1（Bun 下 execution 单测）未通过（exit ' + String(layer1.status ?? layer1.signal ?? layer1.error) + '）——')
  console.error('  Bun 运行时下有断言未过或运行时崩溃，按上方 vitest 明细区分：')
  console.error('  a) Bun 真实行为差异 → 修 runner 源码（src/execution/pi/**）；')
  console.error('  b) 测试 mock 了 Node 内部 API 在 bun 下不成立 → 修测试的 mock 方式；')
  console.error('  禁止为了让测试绿而删除有价值的断言。')
  process.exit(layer1.status ?? 1)
}
console.log('[bun-runner] 层 1 OK：Bun 下 execution 单测全绿')

// ============================================================================
// 层 2：Bun 进程内真 spawn 探针
// ============================================================================

/** 假 pi 子进程脚本（JSONL-RPC echo；文件名 cli.js = pi 入口白名单词形，供分支 1 资格判据命中）。 */
const FAKE_PI_SCRIPT = [
  'import readline from "node:readline";',
  'const mode = process.env.FAKE_PI_MODE ?? "success";',
  'const send = (obj) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };',
  'const SESSION_ID = "bun-probe-sess";',
  'const rl = readline.createInterface({ input: process.stdin });',
  'rl.on("line", (line) => {',
  '  let msg;',
  '  try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.type === "get_state") {',
  '    if (mode === "silent") return;',
  '    send({ type: "response", command: "get_state", success: true, id: msg.id,',
  '      data: { sessionFile: "/tmp/bun-probe/20260910T010101_" + SESSION_ID + ".jsonl", sessionId: SESSION_ID } });',
  '    return;',
  '  }',
  '  if (msg.type !== "prompt") return;',
  '  if (mode === "silent") return;',
  '  if (mode === "eof-exit") return;',
  '  if (mode === "true-exit") { process.exit(0); }',
  '  if (mode === "instant-exit") { process.exit(0); }',
  '  // success：中文 + emoji + 大行（64KB）三段 delta（分多次 write，天然跨 chunk）',
  '  const big = "B".repeat(64 * 1024);',
  '  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "你好，世界🌤" } });',
  '  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: big } });',
  '  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "结尾" } });',
  '  send({ type: "response", command: "prompt", success: true, id: msg.id, data: { disposition: "started" } });',
  '  send({ type: "message_end", message: { stopReason: "stop" } });',
  '  send({ type: "agent_end", willRetry: false, reason: "end_turn" });',
  '  send({ type: "agent_settled" });',
  '  process.exit(0);',
  '});',
  'if (mode === "eof-exit") {',
  '  const onEof = () => process.exit(0);',
  '  process.stdin.once("end", onEof);',
  '  process.stdin.once("close", onEof);',
  '}',
  'if (mode === "instant-exit") { process.exit(0); }',
  'if (mode === "silent") { setInterval(() => {}, 1000); }',
].join('\n')

// 探针主体：bun 直接执行（Bun 原生跑 .ts），import runner 真实源码。
// 段间串行、逐段断言失败即 exit 1。注意：本数组元素是普通字符串字面量（join 成
// 探针源码），探针内部的动态文案一律用 + 拼接，避免双层模板字符串转义。
const PROBE_LINES = [
  'import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";',
  'import { tmpdir } from "node:os";',
  'import { join } from "node:path";',
  'import { pathToFileURL } from "node:url";',
  'import { PassThrough } from "node:stream";',
  '',
  'const RUNNER_SRC = ' + JSON.stringify(RUNNER_SRC) + ';',
  'const FAKE_PI_PATH = ' + 'FAKE_PI_PATH_PLACEHOLDER' + ';',
  '',
  'const results = [];',
  'const record = (step, ok, detail) => {',
  '  results.push({ step, ok, detail: String(detail) });',
  '  if (!ok) throw new Error("probe step [" + step + "] failed: " + String(detail));',
  '};',
  '',
  '// ── 真实源码 import（bun 原生 .ts；workspace 依赖经源文件位置向上解析 node_modules）──',
  'const { spawn, pumpNdjsonLines } = await import(pathToFileURL(join(RUNNER_SRC, "process", "spawn.ts")).href);',
  'const { runSpawnOnce } = await import(pathToFileURL(join(RUNNER_SRC, "runner", "spawn-runner.ts")).href);',
  'const { createActiveChildRegistry } = await import(pathToFileURL(join(RUNNER_SRC, "runner", "active-children.ts")).href);',
  'const { createPiRunnerPort } = await import(pathToFileURL(join(RUNNER_SRC, "runner-port.ts")).href);',
  '',
  'function makeHarness(mode) {',
  '  const rootDir = mkdtempSync(join(tmpdir(), "bun-runner-probe-"));',
  '  const sessionDir = join(rootDir, "probe-runs");',
  '  process.env.FAKE_PI_MODE = mode;',
  '  const argv1Saved = process.argv[1] ?? "";',
  '  // 分支 1 资格判据 = argv[1] basename ∈ pi 入口白名单 + **真实磁盘文件**：',
  '  // 必须把假 pi 写进 rootDir/cli.js，否则 existsSync 不命中 → 落分支 3 事实',
  '  // 探测 → 会 spawn 到本机真 pi（而非假 pi），探针协议断言全错。',
  '  writeFileSync(join(rootDir, "cli.js"), readFileSync(FAKE_PI_PATH));',
  '  // → 复现启动方式 bun <cli.js> <pi args>（Bun 宿主 + node 入口脚本形态）',
  '  process.argv[1] = join(rootDir, "cli.js");',
  '  return { rootDir, sessionDir, argv1Saved };',
  '}',
  'function restoreHarness(h) {',
  '  process.argv[1] = h.argv1Saved;',
  '  delete process.env.FAKE_PI_MODE;',
  '  rmSync(h.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });',
  '}',
  '',
  '// ── 段 1：完整 run 链路（spawn → 握手 → prompt → 中文/跨chunk/大行 ndjson → 正常 settle）──',
  'async function probeFullRun() {',
  '  const h = makeHarness("success");',
  '  const registry = createActiveChildRegistry();',
  '  try {',
  '    const events = [];',
  '    const deltas = [];',
  '    const stateChanges = [];',
  '    const result = await runSpawnOnce(',
  '      {',
  '        subagentId: "bun-probe-run",',
  '        task: "你好，runner",',
  '        agent: "probe-agent",',
  '        model: "prov/model-1",',
  '        sessionDir: h.sessionDir,',
  '        cwd: h.rootDir,',
  '      },',
  '      {',
  '        onEvent: (e) => events.push(e),',
  '        onDelta: (d) => deltas.push(d),',
  '        onChildStateChanged: (p) => stateChanges.push(p),',
  '      },',
  '      registry,',
  '    );',
  '    const content = deltas.join("");',
  '    record("full-run.success", result.success === true, "success=" + result.success + " error=" + (result.error ?? "-"));',
  '    // settled 链的完成信号 = run promise resolve 且 success（agent_settled 由',
  '    // translator 内部消化驱动收链，不透传 onEvent——事件断言用透传的 delta 族）',
  '    record("full-run.delta-events-forwarded", events.filter((e) => e.type === "text_delta").length === 3, "events=" + events.map((e) => e.type).join(","));',
  '    record("full-run.chinese-multibyte", content.includes("你好，世界🌤"), "content-head=" + JSON.stringify(content.slice(0, 24)));',
  '    record("full-run.big-line-64kb", content.includes("B".repeat(64 * 1024)), "content-len=" + content.length);',
  '    record("full-run.session-id", result.sessionId === "bun-probe-sess", "sessionId=" + (result.sessionId ?? "-"));',
  '    // exit 报告是 close 期回调：settled 链先经 runEnd.resolveChatRun 提前 resolve run',
  '    // promise，SIGKILL→exit→close 链随后才走完——微任务泵事件驱动等它（非 sleep）',
  '    for (let i = 0; i < 200 && !stateChanges.some((s) => s.state === "exited"); i++) {',
  '      await new Promise((r) => setImmediate(r));',
  '    }',
  '    record("full-run.child-exit-reported", stateChanges.some((s) => s.state === "exited"), "states=" + stateChanges.map((s) => s.state).join(","));',
  '    record("full-run.registry-unregistered", registry.get("bun-probe-run") === undefined, "child must be unregistered on close");',
  '  } finally {',
  '    restoreHarness(h);',
  '  }',
  '}',
  '',
  '// ── 段 2：runner-port cancel → SIGKILL 杀链 → run resolve + registry 注销 ──',
  'async function probeCancelKills() {',
  '  const h = makeHarness("silent");',
  '  const port = createPiRunnerPort();',
  '  try {',
  '    const stateChanges = [];',
  '    // 事件驱动取消时机：port.run 内部先 await temp prompt 写盘才 spawn/register，',
  '    // 立即 cancel 会扑空（账本尚无 child → no-op）→ silent 子进程永挂。等',
  '    // onChildSpawned（register 之后的宿主回调）再取消，才算真正取消在飞 run。',
  '    let notifySpawned: () => void = () => {};',
  '    const childSpawned = new Promise<void>((resolve) => { notifySpawned = resolve; });',
  '    const runPromise = port.run(',
  '      {',
  '        subagentId: "bun-probe-cancel",',
  '        task: "never settles",',
  '        agent: "probe-agent",',
  '        model: "prov/model-1",',
  '        sessionDir: h.sessionDir,',
  '        cwd: h.rootDir,',
  '      },',
  '      {',
  '        onEvent: () => {},',
  '        onDelta: () => {},',
  '        onChildSpawned: () => notifySpawned(),',
  '        onChildStateChanged: (p) => stateChanges.push(p),',
  '      },',
  '    );',
  '    await childSpawned;',
  '    const cancelPromise = port.cancel("bun-probe-cancel");',
  '    const result = await runPromise;',
  '    await cancelPromise;',
  '    // 同 full-run：exit 报告是 close 期回调，SIGKILL 链随后才到——微任务泵等它',
  '    for (let i = 0; i < 200 && !stateChanges.some((s) => s.state === "exited"); i++) {',
  '      await new Promise((r) => setImmediate(r));',
  '    }',
  '    record("cancel.run-resolved", typeof result.success === "boolean", "success=" + result.success);',
  '    record("cancel.child-killed", stateChanges.some((s) => s.state === "exited" && s.killed === true),',
  '      "states=" + stateChanges.map((s) => s.state + "/" + (s.signal ?? "")).join(","));',
  '    // dispose（实例作用域）：已排空账本的 killAll 不抛（实例隔离语义由单测承载）',
  '    await port.dispose();',
  '    record("cancel.dispose-empty-ok", true, "dispose on drained registry resolves");',
  '  } finally {',
  '    restoreHarness(h);',
  '  }',
  '}',
  '',
  '// ── 段 3：宿主 stdin EOF → 子进程自退 → run 必达 resolve（不挂死）──',
  'async function probeStdinEofExit() {',
  '  const h = makeHarness("eof-exit");',
  '  const registry = createActiveChildRegistry();',
  '  try {',
  '    const result = await runSpawnOnce(',
  '      {',
  '        subagentId: "bun-probe-eof",',
  '        task: "host dies",',
  '        agent: "probe-agent",',
  '        model: "prov/model-1",',
  '        sessionDir: h.sessionDir,',
  '        cwd: h.rootDir,',
  '      },',
  '      {',
  '        onEvent: () => {},',
  '        onDelta: () => {},',
  '        onChildSpawned: (_pid, subagentId) => {',
  '          // 事件驱动（onChildSpawned 回调内）：child 一进账本即关宿主侧 stdin，',
  '          // 子进程收 EOF 自退——模拟宿主死的 stdin EOF 契约。',
  '          registry.get(subagentId)?.stdin?.end();',
  '        },',
  '        onChildStateChanged: () => {},',
  '      },',
  '      registry,',
  '    );',
  '    record("eof.run-resolved", result !== undefined, "run promise must resolve on child self-exit");',
  '    record(',
  '      "eof.unexplained-empty-verdict",',
  '      result.success === false && (result.error ?? "").includes("without any agent activity"),',
  '      "success=" + result.success + " error=" + (result.error ?? "-"),',
  '    );',
  '  } finally {',
  '    restoreHarness(h);',
  '  }',
  '}',
  '',
  '// ── 段 4：Bun API 差异实测 ──',
  'async function probeBunDeltas() {',
  '  // 4a：对已退出子进程 stdin.write（EPIPE 形态）——实测 Bun 下是同步 throw 还是',
  '  // emit error；runner 的防护（tryWriteStdinLine + stdin error listener）不得让',
  '  // 探针进程崩（未捕获异常会让 bun 进程非零退出，外层即红）。',
  '  const rootDir = mkdtempSync(join(tmpdir(), "bun-runner-epipe-"));',
  '  try {',
  '    const epipeSeen = { syncThrow: false, asyncError: "none" };',
  '    const child = spawn(',
  '      { command: process.execPath, args: [FAKE_PI_PATH], env: { ...process.env, FAKE_PI_MODE: "instant-exit" }, cwd: rootDir },',
  '    );',
  '    await new Promise((resolve) => child.once("exit", resolve));',
  '    const stdin = child.stdin;',
  '    stdin.on("error", (err) => { epipeSeen.asyncError = String(err?.code ?? err); });',
  '    try {',
  '      stdin.write(JSON.stringify({ type: "prompt", id: "late", message: "hi" }) + "\\n");',
  '    } catch (err) {',
  '      epipeSeen.syncThrow = true;',
  '      void err;',
  '    }',
  '    // 事件驱动：经有限次 setImmediate 让潜在 async error 事件浮出（微任务清空是',
  '    // 事件循环构造性保证；上限仅作防挂底，到达即按「无 async error」判定）。',
  '    for (let i = 0; i < 20 && epipeSeen.asyncError === "none"; i++) {',
  '      await new Promise((resolve) => setImmediate(resolve));',
  '    }',
  '    record(',
  '      "delta.epipe-contained",',
  '      epipeSeen.syncThrow === true || epipeSeen.asyncError !== "none" || stdin.destroyed === true,',
  '      "syncThrow=" + epipeSeen.syncThrow + " asyncError=" + epipeSeen.asyncError + " destroyed=" + stdin.destroyed,',
  '    );',
  '    record("delta.epipe.no-crash", true, "probe process survived late stdin write");',
  '  } finally {',
  '    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });',
  '  }',
  '',
  '  // 4b：process.kill 负 pid（进程组信号）支持度实测——runner 不用负 pid',
  '  //（spawn 契约 detached:false，无进程组可杀），本项仅记录 Bun 支持度供登记。',
  '  let negPidOutcome;',
  '  try {',
  '    process.kill(-process.pid, 0);',
  '    negPidOutcome = "accepted";',
  '  } catch (err) {',
  '    negPidOutcome = "rejected:" + String(err?.code ?? "unknown");',
  '  }',
  '  record("delta.negative-pid-probe", true, negPidOutcome);',
  '',
  '  // 4c：pumpNdjsonLines 跨 chunk 重组（UTF-8 多字节边界切割 + 多行交错）',
  '  const pt = new PassThrough();',
  '  const lines = [];',
  '  pumpNdjsonLines(pt, (l) => lines.push(l));',
  '  const full = JSON.stringify({ k: "你好🌤" }) + "\\n" + JSON.stringify({ k: 2 }) + "\\n";',
  '  const bytes = Buffer.from(full, "utf8");',
  '  pt.write(bytes.subarray(0, 3)); // 切在「你」的 UTF-8 三字节中间',
  '  pt.write(bytes.subarray(3, Math.floor(bytes.length / 2)));',
  '  pt.end(bytes.subarray(Math.floor(bytes.length / 2)));',
  '  await new Promise((resolve) => pt.once("close", resolve));',
  '  record("delta.pump-multibyte", lines.length === 2 && lines[0].includes("你好🌤"), "lines=" + JSON.stringify(lines));',
  '}',
  '',
  'const steps = [',
  '  ["full-run", probeFullRun],',
  '  ["cancel-kill", probeCancelKills],',
  '  ["stdin-eof", probeStdinEofExit],',
  '  ["bun-deltas", probeBunDeltas],',
  '];',
  'for (const [name, fn] of steps) {',
  '  // stderr 打点（无缓冲）：spawnSync 超时杀进程时 stdout 缓冲会丢，stderr 才能定位挂点',
  '  console.error("[bun-probe] step " + name + " start");',
  '  try {',
  '    await fn();',
  '    console.error("[bun-probe] step " + name + " done");',
  '  } catch (err) {',
  '    console.error("[bun-probe] step " + name + " threw: " + String(err?.stack ?? err));',
  '    process.exit(1);',
  '  }',
  '}',
  'const failed = results.filter((r) => !r.ok);',
  'console.log("[bun-probe] results: " + JSON.stringify(results, null, 2));',
  'if (failed.length > 0) process.exit(1);',
  'console.log("[bun-probe] OK: " + results.length + " checks passed");',
].join('\n')

const workDir = mkdtempSync(join(tmpdir(), 'bun-runner-probe-'))
const fakePiPath = join(workDir, 'cli.js')
const probePath = join(workDir, 'probe.ts')
writeFileSync(fakePiPath, FAKE_PI_SCRIPT)
writeFileSync(probePath, PROBE_LINES.replace('FAKE_PI_PATH_PLACEHOLDER', JSON.stringify(fakePiPath)))

let probeRun
try {
  console.log('[bun-runner] 层 2：bun 进程内真 spawn 探针（full-run / cancel-kill / stdin-eof / bun-deltas）')
  probeRun = spawnSync(bun.cmd, [probePath], {
    cwd: CORE_PKG_DIR,
    encoding: 'utf-8',
    timeout: PROBE_TIMEOUT_MS,
    // 探针走 runner 真实 env 链路：数据目录显式注入探针工作目录（C-proc-26 裸跑规则：
    // 脚本起执行体必须显式注入，mkdtemp 目录即白名单内 tmp）
    env: { ...stripGitRedirectEnv(process.env), TAIJI_AGENT_DATA_DIR: workDir },
  })
} finally {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}

if (probeRun.error !== undefined) {
  console.error('[bun-runner] FAIL：层 2 探针启动失败（' + String(probeRun.error) + '）')
  // 超时（ETIMEDOUT）也走 error 字段——探针的 stderr 打点（step start/done）是唯一
  // 挂点定位线索，必须随失败输出（stdout 缓冲被杀时可能丢，stderr 无缓冲）。
  if (probeRun.stdout) console.error('[bun-runner] 探针 stdout：\n' + probeRun.stdout)
  if (probeRun.stderr) console.error('[bun-runner] 探针 stderr：\n' + probeRun.stderr)
  process.exit(1)
}
if (probeRun.status !== 0) {
  console.error('[bun-runner] FAIL：层 2（Bun 进程内真 spawn 探针）未通过（exit ' + String(probeRun.status ?? probeRun.signal) + '）——')
  console.error('  Bun 下 runner 真 spawn 链路有断言未过或探针崩溃，按上方探针输出修复 runner 源码。')
  if (probeRun.stdout) console.error(probeRun.stdout)
  if (probeRun.stderr) console.error(probeRun.stderr)
  process.exit(probeRun.status ?? 1)
}
console.log('[bun-runner] 层 2 OK：Bun 进程内真 spawn 探针全过')
// 探针 stdout 全量透传（results JSON 是多行块，逐行 filter 会截断）
if (probeRun.stdout) console.log(String(probeRun.stdout).trim())
console.log('[bun-runner] OK：两层全绿（bun ' + bun.version + '）')
