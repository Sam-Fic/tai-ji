/**
 * 真机性能探针共享 harness（零依赖：只用 Node ≥22 全局 WebSocket / fetch / crypto，
 * 不引入任何 npm 包——探针随验收流程在裸 Node 下运行）。
 *
 * 能力单源：runtime WS 连接 / renderer CDP 连接 / GUI 在场校验 / 流式窗 CPU profile 采集
 *          / cpuprofile 双口径聚合（inclusive 沿 parent 链上行 + self-time 帧聚合）。
 *          本文件是连接/校验/拒绝纪律的唯一实装（branch-review dmg-r1-4 收编：原参照实装
 *          perf-derivatives.mjs 已改为消费方，测量工具族内不得另设连接副本）。
 *
 * 拒绝纪律（全探针共用，防「没测到东西」也 PASS）：
 *   - GUI 不在目标 session            → exit 3（DOM 事实判据，非时间推测）
 *   - 窗内采样不足或无渲染活动        → exit 3（测量无效，不产出 PASS/FAIL）
 *   - 流式未在显式 timeout 内完成     → exit 3（超时值是用户显式传入参数，非探针自设墙钟；
 *                                        且超时只弃测，绝不杀任何进程）
 *   - PASS/FAIL 只在测量有效后判定    → exit 0/1
 *
 * 实例解析单源：--repo 派生（resolveDevInstance，含 dataDir 值域守卫）与 verify-taiji
 * 隔离实例派生（resolveIsolatedInstance / resolveProbeInstance，P-08-2）都在本文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawnSync } from 'node:child_process'

export function sleep (ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** CLI 旗标解析（--k v / --k true 两态；值以 -- 开头视为无值开关）。 */
export function parseFlags (argv = process.argv.slice(2)) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const k = a.slice(2)
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) out[k] = true
    else { out[k] = v; i++ }
  }
  return out
}

/** 去掉 /g 旗标：正则在本文件内被反复 .test，带 g 会因 lastIndex 产生状态性漏匹配。 */
function stateless (regex) {
  return regex.global ? new RegExp(regex.source, regex.flags.replace(/g/g, '')) : regex
}

// ── 探针 dataDir 值域守卫（P-08-3）─────────────────────────────────────
/**
 * 探针 --data-dir 值域守卫（纯函数，判定与报错同地，供测试与 resolveDevInstance 共用）。
 *
 * 白名单（对齐官方 dev-instance.mjs resolveCustomDataDir 的树内约束 + 探针合成产物例外）：
 *  - dev 数据树内（~/.taiji-dev/ 前缀，homedir 动态推导），且 ≠ instances 目录本体——
 *    保留目录是既有实例布局的祖先，不可作实例数据目录（--fresh 类整树删除语义）；
 *  - mkdtemp 类临时目录内（os.tmpdir() 前缀）——T17 回填等合成产物目录。
 *
 * 其余一律 throw（三段式：传入值 / 为何拒 / 下一步）。典型违规 = --data-dir ~/.taiji
 * （真实数据目录）：探针会在 prod 会话树内写 pi session JSONL / 崩溃取证行，实测可达
 * （seed-large-session --data-dir ~/.taiji），必须结构性拒绝。
 *
 * @returns {string} 归一化后的绝对路径（'~' 前缀展开为 homedir）
 */
export function assertProbeDataDirAllowed (p) {
  const raw = String(p ?? '')
  const expanded = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw
  const resolved = path.resolve(expanded)
  const devRoot = path.join(os.homedir(), '.taiji-dev')
  const instancesDir = path.join(devRoot, 'instances')
  const tmpRoot = os.tmpdir()
  const inDevTree = resolved.startsWith(devRoot + path.sep) && resolved !== instancesDir
  const inTmpTree = resolved.startsWith(tmpRoot + path.sep)
  if (!inDevTree && !inTmpTree) {
    throw new Error(
      `[probe-harness] --data-dir 值域违规：${resolved}\n` +
      `  现象→原因：该路径不在探针白名单值域（dev 数据树 ${devRoot}/ 内，或临时目录 ${tmpRoot}/ 内）。` +
      `官方 dev-instance.mjs 同口径拒绝树外目录（fs-guard 白名单按 dev 树前缀放行，树外写入绕过测试防线）；` +
      `尤其禁止指向真实数据目录 ~/.taiji——探针写入会污染真实会话与崩溃取证。\n` +
      `  下一步：改用 --data-dir <${devRoot}/instances/<worktree>> 或 verify-taiji 隔离实例目录，` +
      `或去掉 --data-dir（与 --cdp-port 一起）走 dev-instance.mjs --print 派生。`,
    )
  }
  return resolved
}

// ── 实例派生（--repo → dataDir / cdpPort）──────────────────────────────────
/**
 * 经 apps/electron/scripts/dev-instance.mjs --print 解析本 worktree 实例的 dataDir /
 * CDP 端口（探针族不自带端口表：端口按 worktree hash 派生，硬编码即连错实例——
 * docs/testing/render-sampling.md 已知坑「CDP 端口禁硬编码」）。--print 对未启动的
 * 实例也返回派生值（探测/doctor 依赖），实例是否真在运行由调用方连接结果判定
 * （connectRuntime / connectRendererCdp 失败 → exit 3 拒绝纪律）。
 *
 * 显式覆盖（P-08-3 收紧）：--data-dir / --cdp-port 必须成对传入——只传其一 = 把显式
 * 目录与 --print 派生端口拼成「不存在的实例」（两者按同一实例的派生参数绑定，各取一半
 * 是两个实例的参数拼盘）；dataDir 过 assertProbeDataDirAllowed 值域守卫。
 */
/** 显式覆盖参数的值类型 / 成对校验（原 resolveDevInstance 前三个守卫，判定顺序与文案不动）。 */
function assertInstanceOverrides (dataDir, cdpPort) {
  if (dataDir !== undefined && typeof dataDir !== 'string') {
    throw new Error('[probe-harness] --data-dir 需要路径值（--data-dir <dir>，裸旗标无值按用法错误拒测）')
  }
  if (cdpPort !== undefined && typeof cdpPort !== 'string') {
    throw new Error('[probe-harness] --cdp-port 需要端口值（--cdp-port <port>，裸旗标无值按用法错误拒测）')
  }
  if ((dataDir !== undefined) !== (cdpPort !== undefined)) {
    throw new Error(
      '[probe-harness] --data-dir 与 --cdp-port 必须成对传入（现只传其一）——' +
      '数据目录与 CDP 端口由同一实例的派生参数绑定，各取一半 = 两个实例的参数拼盘，连接必错位。\n' +
      '  下一步：两者都传（隔离/自定义实例），或都不传（dev-instance.mjs --print 派生默认实例）。',
    )
  }
}

/** 显式覆盖分支：端口正整数校验 + dataDir 值域守卫。 */
function resolveExplicitInstance (dataDir, cdpPort) {
  const port = Number(cdpPort)
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`[probe-harness] --cdp-port 须为正整数端口：${JSON.stringify(cdpPort)}`)
  }
  return { dataDir: assertProbeDataDirAllowed(dataDir), cdpPort: port }
}

/** 派生分支：经 dev-instance.mjs --print 解析 dataDir / CDP 端口。 */
function resolveDerivedInstance (root) {
  const r = spawnSync('node', [path.join(root, 'apps/electron/scripts/dev-instance.mjs'), '--print'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (r.status !== 0 || !r.stdout) {
    throw new Error(`dev-instance.mjs --print 失败（exit=${r.status}）：${(r.stderr || '').slice(-400)}`)
  }
  const dir = /数据目录:\s*(\S+)/.exec(r.stdout)?.[1]
  const derivedPort = Number(/CDP:\s*http:\/\/localhost:(\d+)/.exec(r.stdout)?.[1])
  if (!dir || !Number.isFinite(derivedPort) || derivedPort <= 0) {
    throw new Error('--print 输出解析失败（数据目录 / CDP 行缺失）——装配器输出形态漂移，拒测')
  }
  return { dataDir: dir, cdpPort: derivedPort }
}

export function resolveDevInstance (repoRoot, { dataDir, cdpPort } = {}) {
  const root = path.resolve(repoRoot)
  assertInstanceOverrides(dataDir, cdpPort)
  if (dataDir !== undefined && cdpPort !== undefined) return resolveExplicitInstance(dataDir, cdpPort)
  return resolveDerivedInstance(root)
}

// ── 隔离实例派生（P-08-2：verify-taiji --name <name> 实例）──────────────────
/**
 * 按 verify-taiji 隔离实例名解析实例参数（resolveDevInstance 的隔离实例入口）。
 *
 * verify-taiji（run.mjs）以 --name <name> 起的隔离实例：dataDir = ~/.taiji-dev/verify-<runId>
 * （不经默认实例的 worktree hash 派生），CDP 端口按实例名 hash 派生（dev-instance-lib.mjs
 * deriveParams(name) 公式）——与默认实例端口段互不相干（默认探针 CDP 9244 vs 隔离实例如
 * --name iso1 → 9368），沿用 --print 派生必连错实例。实例名 ↔ dataDir ↔ cdpPort 的持久
 * 关联在 launch 时落盘 <dataDir>/verify-instance.json（instance.mjs launch 段），本函数
 * 以它为单一事实源扫描还原；记录 pid 用 kill(pid, 0) 事实查询过滤已死记录（同步存活
 * 查询，非时间推测）。端口派生公式不在本文件复刻——读记录（launch 时由同一公式产出）
 * 避免公式漂移双源。
 *
 * @param {string} repoRoot worktree 根（同名记录多条时优先匹配记录的 repo 字段）
 * @param {{ name: string }} opts verify-taiji --name 的实例名（必填）
 * @returns {{ dataDir: string, cdpPort: number }}
 */
export function resolveIsolatedInstance (repoRoot, { name } = {}) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(`[probe-harness] --instance-name 需要合法实例名（verify-taiji --name 的值，如 iso1）：${JSON.stringify(name)}`)
  }
  const devRoot = path.join(os.homedir(), '.taiji-dev')
  let dirs = []
  try { dirs = fs.readdirSync(devRoot).filter((d) => d.startsWith('verify-')) } catch { /* dev 树不存在 */ }
  const candidates = []
  for (const d of dirs) {
    const dir = path.join(devRoot, d)
    let meta
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'verify-instance.json'), 'utf8')) } catch { continue }
    if (meta?.instanceName !== name) continue
    candidates.push({ dir, meta })
  }
  if (candidates.length === 0) {
    throw new Error(
      `[probe-harness] 未找到实例名 ${name} 的 verify-taiji 隔离实例记录（~/.taiji-dev/verify-*/verify-instance.json 无 instanceName=${name}）。\n` +
      `  现象→原因：--instance-name 只解析 verify-taiji 已 launch 过的隔离实例，无记录 = 实例从未启动或名字不符。\n` +
      `  下一步：先经 verify-taiji --name ${name} 起实例，或去掉 --instance-name 走默认实例派生。`,
    )
  }
  const alive = candidates.filter(({ meta }) => {
    const pid = Number(meta.pid)
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
  })
  if (alive.length === 0) {
    throw new Error(
      `[probe-harness] 实例名 ${name} 的隔离实例记录在册（${candidates.map((c) => c.dir).join(', ')}）但记录 pid 均不在运行。\n` +
      `  现象→原因：launch 记录是持久文件，pid 存活以 kill(pid, 0) 事实查询判定，全死 = 实例已收尾。\n` +
      `  下一步：重新 verify-taiji --name ${name} 起实例，或去掉 --instance-name 走默认实例派生。`,
    )
  }
  let hit = alive
  const repoResolved = path.resolve(repoRoot)
  const sameRepo = hit.filter(({ meta }) => typeof meta.repo === 'string' && path.resolve(meta.repo) === repoResolved)
  if (sameRepo.length > 0) hit = sameRepo
  if (hit.length > 1) {
    throw new Error(
      `[probe-harness] 实例名 ${name} 命中多个在跑隔离实例（${hit.map((c) => `${c.dir}(cdp=${c.meta.cdpPort})`).join(', ')}）——无法唯一解析。\n` +
      `  下一步：收掉多余实例，或改用 --data-dir <dir> --cdp-port <port> 成对直指目标实例。`,
    )
  }
  const { dir, meta } = hit[0]
  const cdpPort = Number(meta.cdpPort)
  if (!Number.isInteger(cdpPort) || cdpPort <= 0) {
    throw new Error(`[probe-harness] 隔离实例记录 cdpPort 非法（${JSON.stringify(meta.cdpPort)}）：${dir}——记录损坏，重起实例`)
  }
  return { dataDir: dir, cdpPort }
}

/**
 * 探针 CLI 实例解析统一入口：--instance-name 走 verify-taiji 隔离实例派生
 * （resolveIsolatedInstance），否则走 --repo 派生（resolveDevInstance，行为向后兼容）。
 */
export function resolveProbeInstance (repoRoot, { instanceName, dataDir, cdpPort } = {}) {
  if (instanceName !== undefined) {
    if (typeof instanceName !== 'string') {
      throw new Error('[probe-harness] --instance-name 需要实例名值（--instance-name <name>）')
    }
    return resolveIsolatedInstance(repoRoot, { name: instanceName })
  }
  return resolveDevInstance(repoRoot, { dataDir, cdpPort })
}

/** CDP Runtime.evaluate（returnByValue + awaitPromise；页面侧注入 / 读数统一入口）。 */
export async function evaluatePage (cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) {
    throw new Error(`page evaluate failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
  }
  return r.result?.value
}

// ── runtime WS 协议（照搬 perf-derivatives.mjs connectRuntime）────────────────
export async function connectRuntime (dataDir) {
  const runtimePort = Number(fs.readFileSync(path.join(dataDir, 'runtime.port'), 'utf8').trim())
  const token = fs.readFileSync(path.join(dataDir, 'runtime-token'), 'utf8').trim()
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${runtimePort}`)
    let seq = 0
    const pending = new Map()
    const events = []
    ws.addEventListener('message', (ev) => {
      const frame = JSON.parse(ev.data)
      if (frame.type === 'auth.result') return
      if (frame.id !== undefined && pending.has(frame.id)) {
        const p = pending.get(frame.id)
        pending.delete(frame.id)
        if (frame.type === 'error') p.reject(new Error(JSON.stringify(frame.payload)))
        else p.resolve(frame.payload)
        return
      }
      events.push(frame)
    })
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'auth', payload: { token } }))
      setTimeout(() => resolve({
        call (type, payload, timeoutMs = 60000) {
          return new Promise((res, rej) => {
            const id = `probe-${++seq}`
            pending.set(id, { resolve: res, reject: rej })
            ws.send(JSON.stringify({ id, type, payload }))
            setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error(`rpc ${type} timeout`)) } }, timeoutMs)
          })
        },
        events,
        ws,
      }), 300)
    })
    ws.addEventListener('error', () => reject(new Error('runtime ws error')))
    setTimeout(() => reject(new Error('runtime ws open timeout')), 10000)
  })
}

/**
 * conflation-ack 泵（chat-log conflation-ack 枝）：订阅后周期性回 `client.ack` 水位。
 *
 * 为什么需要：runtime 出站层的 DeltaBatchCoalescer 按 ack 事实判定消费方滞后——从未 ack 的
 * 连接（含探针）一律扣留 message.delta_batch（引导位，ADR-0206 ③），首条 ack 到达即放行。
 * renderer 生产客户端逐帧回水位；探针不 ack 则窗内永远看不到 delta 帧（T7/T11 的帧数判据
 * 全部落空）。本函数在订阅 reply 的 lastSeq 基础上跟踪后续帶 seq 帧的最大值并周期回报。
 *
 * 返回 stop()；探针收尾调用，不调也安全（ws 关闭后 send 抛错被吞）。
 */
export function startAckPump (rt, sid, intervalMs = 200) {
  let maxSeq = 0
  const sendAck = () => {
    try { rt.ws.send(JSON.stringify({ type: 'client.ack', payload: { sessionId: sid, watermark: maxSeq } })) } catch { /* ws 已关 */ }
  }
  const track = () => {
    for (const f of rt.events) {
      const s = f?.seq
      if (typeof s === 'number' && s > maxSeq) maxSeq = s
    }
  }
  const timer = setInterval(() => { track(); sendAck() }, intervalMs)
  return {
    /** 订阅 reply 到手后调用：把基线推到 subscribe 快照边界 */
    baseline (lastSeq) { if (Number.isFinite(lastSeq) && lastSeq > maxSeq) maxSeq = lastSeq; sendAck() },
    stop () { clearInterval(timer) },
  }
}

// ── renderer CDP（连接单源；perf-derivatives 等采集探针共用）──────────────
export async function connectRendererCdp (cdpPort) {
  return new Promise((resolve, reject) => {
    fetch(`http://127.0.0.1:${cdpPort}/json/list`)
      .then((r) => r.json())
      .then((list) => {
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        if (!page) throw new Error('no renderer target')
        // renderer 崩溃后 main 会加载 data:text/html 静态错误页：必须 fail-visible，
        // 否则下游 GUI 校验只会报「未切到目标 session」，把排查引向错误方向。
        if (String(page.url ?? '').startsWith('data:text/html')) {
          throw new Error('renderer 已崩溃（CDP 目标是静态错误页 data:text/html）——重启 dev 实例后重跑（bash scripts/perf-probes/b5-start-instance.sh）')
        }
        const ws = new WebSocket(page.webSocketDebuggerUrl)
        let seq = 0
        const pending = new Map()
        const listeners = new Map()
        ws.addEventListener('message', (ev) => {
          const msg = JSON.parse(ev.data)
          if (msg.id !== undefined && pending.has(msg.id)) {
            const p = pending.get(msg.id)
            pending.delete(msg.id)
            if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))
            else p.resolve(msg.result)
            return
          }
          if (msg.method) for (const cb of listeners.get(msg.method) ?? []) cb(msg.params)
        })
        ws.addEventListener('open', () => resolve({
          send (method, params = {}) {
            return new Promise((res, rej) => {
              const id = ++seq
              pending.set(id, { resolve: res, reject: rej })
              ws.send(JSON.stringify({ id, method, params }))
            })
          },
          /** 订阅 CDP 事件（非 id 帧），用于 console 采集等推式通道 */
          on (method, cb) {
            if (!listeners.has(method)) listeners.set(method, [])
            listeners.get(method).push(cb)
          },
          close: () => ws.close(),
        }))
        ws.addEventListener('error', () => reject(new Error('cdp ws error')))
      })
      .catch(reject)
  })
}

/**
 * renderer console 采集（批3 T1/T3）：启用 Runtime 并累积 consoleAPICalled 文本。
 * worker 的 console 消息经主线程转发同样出现在 page target 的事件流里——worker 侧
 * 成本日志（init/job 耗时）与降级出声都经此通道采集。
 * 必须在页面加载完成前 enable 才能收到后续消息（探针在连 CDP 后立即调用）。
 */
export async function collectConsoleMessages (cdp) {
  const messages = []
  await cdp.send('Runtime.enable')
  cdp.on('Runtime.consoleAPICalled', (p) => {
    const text = (p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
    messages.push({ type: p.type, text })
  })
  return messages
}

// ── GUI 在场校验（校验单源；原照搬自 perf-derivatives.mjs GUI 校验段，已回收为消费方）──────
// session.switch RPC 只广播激活信号，renderer 未必真切过去（实测：RPC 成功而
// [data-session-id] 仍指旧 session）。若 GUI 不在目标 session，目标 session 的流式不渲染
// 进任何可见窗 ⇒ 族成本 0 ⇒ 与「优化生效」产出同一行 RESULT PASS。
// 判据 = DOM 事实，不靠时间推测。
/** 磁盘预置会话（seed-* 脚本直写 session JSONL）不经 runtime 广播，侧栏 session.list 不含它——
 *  经 GUI「新建任务」同源通道 session.create 触发 broadcastSessionList 刷新，让预置会话进侧栏，
 *  随后删除脉冲会话。[HISTORICAL] 曾改为不删：删除刚创建的会话会让 runtime 收到孤儿
 *  HOLDER_INSTANCE_NOT_FOUND error 帧并整体关机——该 holder 缺陷已修
 *  （docs/todo/holder-orphan-error-frame-runtime-suicide.md，commit 1659cbb26：实例级 error 帧
 *  不升级 fatal），不删的代价是每次探针跑都留一个占位会话（finish 终裁实测堆到 129 个）。
 *  返回是否成功发了脉冲（不判刷新结果）。 */
export async function refreshSessionListViaBump (rt, cwd, tag = 'refresh') {
  let bumpId = ''
  try {
    const bump = await rt.call('session.create', { cwd, label: `${tag}-${Date.now().toString(36)}`, clientUuid: `${tag}-${Math.random().toString(36).slice(2)}` }, 60_000)
    bumpId = bump?.session?.id ?? bump?.sessionId ?? ''
  } catch { return false }
  await sleep(1500)
  if (bumpId) { try { await rt.call('session.delete', { sessionId: bumpId }, 30_000) } catch { /* best-effort */ } }
  return true
}

/** 实例静默门：等 renderer 无任何进行中的回合（chat store 任一分区 isGenerating / pendingSend 非空）
 *  再继续。串行验收（tree-plant finish）下前序 case 留下仍在跑的 pi 回合：后台 delta 到达让
 *  heap 快照锯齿（T19 假阳 9–16 MiB/循环）、composer 提交落在 pi reload 窗口（T8 布簿观察不到）。
 *  事件驱动（轮询 DOM/store 事实），预算内未静默返回 false 由调用方弃测（不判死、不杀进程）。 */
export async function waitInstanceQuiet (cdp, budgetMs) {
  const deadline = Date.now() + budgetMs
  for (;;) {
    const busy = await cdp.send('Runtime.evaluate', {
      expression: `(() => { const app = document.querySelector('#app')?.__vue_app__; const chat = app?.config?.globalProperties?.$pinia?._s?.get('chat'); if (!chat || typeof chat.isGenerating !== 'function') return 'nostore'; let n = 0; for (const sid of chat.messages.keys()) { if (chat.isGenerating(sid)) n += 1 } const pending = chat.pendingSend; return n + (pending ? pending.size : 0) })()`,
      returnByValue: true,
    }).then((r) => r.result?.value).catch(() => 'nostore')
    if (busy === 0) return true
    if (Date.now() > deadline) return false
    await sleep(400)
  }
}

export async function ensureGuiOnSession (cdp, sid) {
  // 活跃会话判据 = 侧栏激活行（active 态绑定 text-neutral-fg）的 data-session-id。
  // [HISTORICAL] 原全局 [data-session-id] 首元素在 tray/btw 面板态会残留旧 sid（误判），
  // 同 ensureGuiOnSessionViaLabel 的修复口径。
  const guiSid = () => cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const row = document.querySelector('.session-item.text-neutral-fg[data-session-id]')
      return row ? row.getAttribute('data-session-id') : ''
    })()`,
    returnByValue: true,
  }).then((r) => String(r.result?.value ?? ''))
  // 轮询而非单次断言：session.switch 的 renderer 生效 + 首帧渲染是异步的，冷启动 GUI
  // 甚至可能还没挂出 [data-session-id]（单次断言拿到空串会误判）。
  await cdp.send('Runtime.enable')
  let active = ''
  for (let i = 0; i < 40; i++) {
    active = await guiSid()
    if (active === sid) break
    await sleep(500)
  }
  // RPC 切换未生效 ⇒ 点侧栏最新项（acceptance case 刚建/刚激活的目标 session 即最新项）。
  // 侧栏项文本是「项目名 + 时间」不含 sid，按 sid 匹配恒失败，故不能按 sid 找项。
  if (active !== sid) {
    console.log(`[probe] RPC 切换未生效（当前 ${active || '<空>'}），改走侧栏点击`)
    await cdp.send('Runtime.evaluate', {
      expression: `(() => { const items = [...document.querySelectorAll('.session-item')]; if (items[0]) items[0].click(); return items.length })()`,
      returnByValue: true,
    })
    for (let i = 0; i < 40; i++) {
      active = await guiSid()
      if (active === sid) break
      await sleep(500)
    }
  }
  if (active !== sid) {
    console.error(`[probe] GUI 未切到目标 session ${sid}（当前 ${active || '<空>'}）——拒绝采集（否则真空 PASS）`)
    process.exit(3)
  }
  console.log(`[probe] GUI on target session: ${active}`)
}

// ── cpuprofile 索引与窗内样本迭代（inclusive / self-time / 有效性三口径共用）───
function buildIndex (profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]))
  const parent = new Map()
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
  return { byId, parent }
}

/** 帧标签：`<fn> @ <url 末段>:<line+1>`（末段去 file:// 前缀与 ?query，dev 下 Vite 带查询串）。 */
function frameLabel (cf) {
  const file = (cf.url || '').replace('file://', '').split('/').slice(-1)[0].split('?')[0]
  return `${cf.functionName || '(anonymous)'} @ ${file}:${cf.lineNumber + 1}`
}

/** 窗内样本生成器：时间轴 = timeDeltas 累加（µs→s，相对 profile 起点），半开区间 [from, to)。 */
function * windowSamples (profile, relFromS, relToS) {
  const { byId } = buildIndex(profile)
  const from = relFromS ?? 0
  const to = relToS ?? Infinity
  let acc = 0
  for (let i = 0; i < profile.samples.length; i++) {
    const deltaUs = profile.timeDeltas[i]
    const sec = acc / 1e6
    acc += deltaUs
    if (sec < from || sec >= to) continue
    yield { node: byId.get(profile.samples[i]), deltaUs }
  }
}

function toSeconds (usMap) {
  const out = new Map()
  for (const [k, us] of usMap) out.set(k, us / 1e6)
  return out
}

/**
 * inclusive（total）time：沿 parent 链上行，累加 timeDeltas。算法逐字同
 * profiling-data/inclusive.mjs，入参改为 profile 对象 + 相对秒窗 + 正则；返回
 * Map<label, seconds>（已按正则过滤）。
 *
 * 去重粒度 = 「样本 × 匹配标签」：同一帧在一栈内递归只计一次（Set 去重），但一栈内出现多个
 * **不同** 匹配帧时（如 UserBubble.vue 的 _sfc_render 与栈内另一个 UserBubble.vue 帧），
 * 该样本的 delta 对每个不同标签各计一次——这是 inclusive.mjs 的既定语义（组件多实例/多帧
 * 同栈时按帧分别计），前后对比两侧同口径，不影响可比性。
 */
export function inclusiveByLabel (profile, relFromS, relToS, regex) {
  const re = stateless(regex)
  const { byId, parent } = buildIndex(profile)
  const us = new Map()
  for (const { node: start, deltaUs } of windowSamples(profile, relFromS, relToS)) {
    if (!start) continue
    const seen = new Set()
    let cur = start.id
    while (cur !== undefined) {
      const n = byId.get(cur)
      if (!n) break
      const l = frameLabel(n.callFrame)
      if (re.test(l)) seen.add(l)
      cur = parent.get(cur)
    }
    for (const l of seen) us.set(l, (us.get(l) ?? 0) + deltaUs)
  }
  return toSeconds(us)
}

/**
 * self-time：样本落点帧自身耗时（同 perf-derivatives.mjs analyze 的聚合口径），按正则过滤。
 * 返回 Map<label, seconds>（已按正则过滤）。
 */
export function selfTimeByLabel (profile, relFromS, relToS, regex) {
  const re = stateless(regex)
  const us = new Map()
  for (const { node, deltaUs } of windowSamples(profile, relFromS, relToS)) {
    if (!node) continue
    const l = frameLabel(node.callFrame)
    if (!re.test(l)) continue
    us.set(l, (us.get(l) ?? 0) + deltaUs)
  }
  return toSeconds(us)
}

/** 窗内采样总量与空闲占比（测量有效性判据，同 perf-derivatives 双断言口径）。 */
export function windowStats (profile, relFromS, relToS) {
  let totalUs = 0
  let idleUs = 0
  for (const { node, deltaUs } of windowSamples(profile, relFromS, relToS)) {
    totalUs += deltaUs
    if (node && (node.callFrame.functionName || '') === '(idle)') idleUs += deltaUs
  }
  return {
    sampledS: totalUs / 1e6,
    nonIdleRatio: totalUs > 0 ? 1 - idleUs / totalUs : 0,
  }
}

/**
 * 流式窗 CPU profile 采集：runtime WS + renderer CDP → Profiler.start → delivery.submit
 * → GUI 在场校验 → 窗口等待 → Profiler.stop。返回 { profile, relFromS, relToS, sampledS, nonIdleRatio }。
 * relFrom = (sendWall - profilerStartWall)/1000，relTo = relFrom + windowMs/1000（流式窗自发送时刻起算）。
 * 测量无效（采样不足 / 无渲染活动）→ exit 3（绝不空数据 PASS）。
 */
export async function captureStreamingProfile ({ dataDir, sid, cdpPort, prompt, windowMs, savePath }) {
  const rt = await connectRuntime(dataDir)
  const cdp = await connectRendererCdp(cdpPort)
  console.log('[probe] connected runtime + renderer CDP')

  await cdp.send('Profiler.enable')
  await cdp.send('Profiler.start')
  const profilerStartWall = Date.now()
  console.log('[probe] profiler started, sending prompt...')

  const clientUuid = `u-${crypto.randomUUID()}`
  await rt.call('delivery.submit', { sessionId: sid, content: prompt, clientUuid }, 30000)
  const sendWall = Date.now()
  console.log('[probe] prompt submitted, streaming window running...')

  await ensureGuiOnSession(cdp, sid)
  await sleep(windowMs)

  const stopped = await cdp.send('Profiler.stop')
  const profile = stopped.profile
  cdp.close()
  rt.ws.close()
  console.log(`[probe] profile captured: ${profile.samples.length} samples, ${(profile.timeDeltas.reduce((a, b) => a + b, 0) / 1e6).toFixed(1)}s sampled`)

  const relFromS = (sendWall - profilerStartWall) / 1000
  const relToS = relFromS + windowMs / 1000
  console.log(`[probe] streaming window ${relFromS.toFixed(1)}s..${relToS.toFixed(1)}s`)

  // 测量有效性断言：只有上界阈值时，「窗内什么都没发生」与「优化生效」同为 0.000s PASS。
  // 判据取两组事实：① 采样量足够（profile 真的在记录）；② 窗内确有渲染活动（非 idle 样本
  // 占比下限）——流式期主线程不可能全 idle。
  const { sampledS, nonIdleRatio } = windowStats(profile, relFromS, relToS)
  const sampledOk = sampledS >= (windowMs / 1000) * 0.5
  const activeOk = nonIdleRatio >= 0.02
  if (!sampledOk || !activeOk) {
    console.error(`[probe] 测量无效：sampled=${sampledS.toFixed(1)}s（需 ≥${(windowMs / 2000).toFixed(1)}s）nonIdle=${(nonIdleRatio * 100).toFixed(1)}%（需 ≥2%）——窗内无流式活动，拒绝判定`)
    process.exit(3)
  }
  console.log(`[probe] measurement valid: sampled=${sampledS.toFixed(1)}s nonIdle=${(nonIdleRatio * 100).toFixed(1)}%`)

  if (savePath) {
    fs.mkdirSync(path.dirname(savePath), { recursive: true })
    fs.writeFileSync(savePath, JSON.stringify(profile))
    console.log(`[probe] profile saved -> ${savePath}`)
  }
  return { profile, relFromS, relToS, sampledS, nonIdleRatio }
}

/**
 * 等本 session 的 message.complete（runtime events 累加数组 + 轮询增量，不占一条监听链）。
 * timeoutMs = 用户显式传入的等待预算；到期返回 null（调用方按测量无效 exit 3），
 * 探针不做任何杀进程/判死动作（挂死收终归用户）。
 */
export async function waitForSessionComplete (rt, sid, timeoutMs) {
  // 必须先 session.subscribe 才会收到该 session 的广播帧（message.complete）；未订阅则 rt.events
  // 收不到终态 → 轮询超时（vp chat.wait 同此：subscribe 后 waitTurnEnd）。
  try { await rt.call('session.subscribe', { sessionId: sid }, 30000) } catch { /* 订阅失败仍尝试轮询，下方超时收终 */ }
  const deadline = Date.now() + timeoutMs
  // 只认订阅后到达的帧，防匹配订阅前的陈旧 complete。
  let scanned = rt.events.length
  const endTypes = new Set(['message.complete', 'message.error', 'message.stream_error', 'session.exited'])
  while (Date.now() < deadline) {
    for (let i = scanned; i < rt.events.length; i++) {
      const f = rt.events[i]
      if (endTypes.has(f.type) && f.payload?.sessionId === sid) return f
    }
    scanned = rt.events.length
    await sleep(100)
  }
  return null
}

/** 数 <dataDir>/logs/<prefix>*.log 中命中 regex 的行数（文件/目录不存在按 0）。 */
export function countLogLines (dataDir, prefix, regex) {
  const re = stateless(regex)
  const dir = path.join(dataDir, 'logs')
  let files = []
  try {
    files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.log'))
  } catch {
    return 0
  }
  let n = 0
  for (const f of files) {
    let text = ''
    try { text = fs.readFileSync(path.join(dir, f), 'utf8') } catch { continue }
    for (const line of text.split('\n')) if (re.test(line)) n++
  }
  return n
}

// ── 批5 干净测量新增原语（三进程同运行采集 + 环境声明）─────────────────────────

/** 1 分钟 load avg（`uptime` 末段；解析失败返回 null）。 */
export function readLoadAvg () {
  const r = spawnSync('uptime', [], { encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0) return null
  const m = /load averages?:\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(r.stdout)
  return m ? { m1: Number(m[1]), m5: Number(m[2]), m15: Number(m[3]) } : null
}

/** ps time 串（[H:]MM:SS.ss）→ 秒。 */
function psTimeToSec (t) {
  const parts = String(t).trim().split(':').map(Number)
  if (parts.some((n) => !Number.isFinite(n))) return 0
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1]
}

/**
 * 进程组瞬时 CPU 占比（两次 `ps -o time` 采样差 / 间隔秒；macOS 无 /proc）。
 * 返回 [{pid, cpuPct, cmd}]；cmd 截断到 120 字符（环境声明用）。
 */
export function instantCpuOf (pids, intervalMs = 1000) {
  const list = pids.filter(Boolean)
  if (list.length === 0) return []
  const sample = () => {
    const r = spawnSync('ps', ['-o', 'pid,time,command', '-p', list.join(',')], { encoding: 'utf8', timeout: 10_000 })
    const out = new Map()
    for (const line of (r.stdout ?? '').split('\n').slice(1)) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line)
      if (m) out.set(Number(m[1]), { t: psTimeToSec(m[2]), cmd: m[3].slice(0, 120) })
    }
    return out
  }
  const a = sample()
  spawnSync('sleep', [String(intervalMs / 1000)], { timeout: intervalMs + 2000 })
  const b = sample()
  return list.map((pid) => {
    const x = a.get(pid); const y = b.get(pid)
    if (!x || !y) return { pid, cpuPct: null, cmd: y?.cmd ?? x?.cmd ?? '' }
    return { pid, cpuPct: Number(((y.t - x.t) / (intervalMs / 1000) * 100).toFixed(1)), cmd: y.cmd }
  })
}

/** HTTP GET JSON（inspector /json/list 用；零依赖）。 */
function httpGetJson (url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => { try { resolve(JSON.parse(body)) } catch { resolve(null) } })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
  })
}

/**
 * Node inspector（SIGUSR1 激活 / --inspect 拉起）的 CDP 客户端。
 * match = 目标 url 需包含的子串（runtime 传 'runtime/src/index.ts'，pi 传 'cli.js'）。
 * 轮询直到目标出现或超时（超时返回 null——调用方按「inspector 不可用」走回退路径）。
 */
export async function connectNodeInspector (port, match, { timeoutMs = 20000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  let target = null
  while (Date.now() < deadline) {
    const list = await httpGetJson(`http://127.0.0.1:${port}/json/list`)
    if (Array.isArray(list)) {
      target = list.find((t) => t.webSocketDebuggerUrl && String(t.url ?? '').includes(match)) ?? null
      if (!target && list.length === 1 && list[0].webSocketDebuggerUrl) target = list[0]
    }
    if (target) break
    await sleep(intervalMs)
  }
  if (!target) return null
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  let seq = 0
  const pending = new Map()
  const listeners = new Map()
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', () => reject(new Error('inspector ws error')))
    setTimeout(() => reject(new Error('inspector ws open timeout')), 10000)
  })
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))
      else p.resolve(msg.result)
      return
    }
    if (msg.method) for (const cb of listeners.get(msg.method) ?? []) cb(msg.params)
  })
  return {
    target,
    send (method, params = {}) {
      return new Promise((res, rej) => {
        const id = ++seq
        pending.set(id, { resolve: res, reject: rej })
        ws.send(JSON.stringify({ id, method, params }))
      })
    },
    on (method, cb) {
      if (!listeners.has(method)) listeners.set(method, [])
      listeners.get(method).push(cb)
    },
    close: () => ws.close()
  }
}

/**
 * 任意 CDP 客户端的窗口化 CPU profile：Profiler.enable/start → 调用方执行被测动作 →
 * Profiler.stop。返回 { profile, startWall }（startWall 供调用方算 send 相对窗）。
 */
export async function startProfiler (client) {
  await client.send('Profiler.enable')
  await client.send('Profiler.start')
  return Date.now()
}

export async function stopProfiler (client) {
  const stopped = await client.send('Profiler.stop')
  return stopped.profile
}

// ── 批5：GUI 在场校验的可观测锚点升级 ────────────────────────────────────────
// 现状事实（verify-taiji capabilities/session.md「已知空洞」#1 登记）：会话行**没有**
// `data-session-id`，`[data-session-id]` 只出现在 tray/btw 面板上；面板态的可观测锚点是
// `[data-testid="panel-session-label"]` 的文本（= 会话 label）。首轮探针用 `[data-session-id]`
// 在本仓当前版本恒为空串 ⇒ 会在 GUI 已正确切换的情况下误判「未切到目标 session」。
// 本函数按三级事实判据，逐级退让：
//   ① `[data-session-id]` 出现且等于 sid（老形态 / tray 面板在场时）
//   ② `panel-session-label` 文本 === 期望 label（当前形态）
//   ③ 目标 session 行可见并被激活：展开折叠的项目组 → 点 `.session-item` 的 aria-label 命中项
// 全部用 DOM 事实判定，无时间推测（轮询只用于等异步渲染，超时即拒绝采集）。
export async function ensureGuiOnSessionViaLabel (cdp, sid, label, { timeoutMs = 25000 } = {}) {
  await cdp.send('Runtime.enable')
  const ev = async (expr) => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    return r.result?.value
  }
  // 活跃会话判据（三级事实，全部 DOM）：
  // ① 侧栏激活行（active 态绑定 text-neutral-fg，CSS hover 伪类不写 classList）+
  // ② panel 卡头 label === 期望 label。
  // [HISTORICAL] 原 ① 用全局 [data-session-id] === sid：该属性在会话行与 tray/btw 面板
  // 均存在，面板态残留旧 sid 会在「已正确切换」时误判未切（2026-12-13 T7 实测）——改为
  // 只认侧栏激活行的行内属性，面板残留不再干扰。
  const sidMatch = () => ev(`(() => {
    const row = document.querySelector('.session-item.text-neutral-fg[data-session-id]')
    return row ? row.getAttribute('data-session-id') : ''
  })()`)
  const labelMatch = () => ev(`(document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim()`)

  const deadline = Date.now() + timeoutMs
  for (;;) {
    if ((await sidMatch()) === sid) { console.log(`[probe] GUI on target session via sidebar active row: ${sid}`); return true }
    // panel-session-label 不作「已在目标」判据：标题是乐观更新，且 seed 幂等重跑后同 label 可能有
    // 多个会话（旧 sid 仍在 runtime 内存侧栏）——按 label 判会把「停在旧会话」误判为目标已到场
    // （2026-12-14 finish 终裁 T11 实测：label 匹配但 MessageStream 仍是旧会话，窗内零渲染变更）
    if (Date.now() > deadline) break
    await sleep(400)
  }

  // ③ 展开所有折叠项目组，再点 aria-label 命中目标 label 的会话行
  console.log('[probe] RPC 切换未在 DOM 上体现，改走侧栏：展开项目组 → 点击目标会话行')
  await ev(`(() => {
    const anchors = [...document.querySelectorAll('[data-testid="default-project-anchor"], [data-testid^="project-anchor-"]')];
    for (const a of anchors) if (a.getAttribute('aria-expanded') === 'false') a.click();
    return anchors.length;
  })()`)
  await sleep(600)
  const clicked = await ev(`(() => {
    const rows = [...document.querySelectorAll('.session-item')];
    const wantSid = ${JSON.stringify(sid ?? '')};
    const want = ${JSON.stringify(label ?? '')};
    // 优先 data-session-id 精确行（会话行现役携带该属性；rename-session 会改写 aria-label），
    // label 包含匹配只作兑底
    const hit = rows.find((r) => wantSid && r.getAttribute('data-session-id') === wantSid)
      ?? rows.find((r) => (r.getAttribute('aria-label') || '').includes(want));
    if (hit) {
      // 完整指针序列而非 hit.click()：应用侧切换门需要 pointerdown（HTMLElement.click() 只派发
      // 单一 click，2026-12-14 dev 真机实测不触发切换——T19 探针同款修复）
      const b = hit.getBoundingClientRect()
      const o = { bubbles: true, cancelable: true, clientX: b.x + b.width / 2, clientY: b.y + b.height / 2, view: window, button: 0 }
      hit.dispatchEvent(new PointerEvent('pointerdown', o))
      hit.dispatchEvent(new MouseEvent('mousedown', o))
      hit.dispatchEvent(new PointerEvent('pointerup', o))
      hit.dispatchEvent(new MouseEvent('mouseup', o))
      hit.dispatchEvent(new MouseEvent('click', o))
      return true
    }
    return rows.length;
  })()`)
  console.log(`[probe] sidebar click -> ${clicked}`)

  const deadline2 = Date.now() + timeoutMs
  for (;;) {
    if ((await sidMatch()) === sid) { console.log(`[probe] GUI on target session via sidebar active row: ${sid}`); return true }
    if (Date.now() > deadline2) break
    await sleep(400)
  }
  console.error(`[probe] GUI 未切到目标 session（sid=${sid} label="${label}"；当前 panel label="${await labelMatch()}"）`)
  return false
}
