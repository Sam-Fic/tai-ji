# D2 核实记录 — cluster 2（环境/性能论据探针）· usage-ledger

- 角色：D2 深评核实者（簇 2：环境论据探针），只核实登记，不改设计
- 日期：2026-12-01
- 设计文档：`.tmp/tech-design/usage-ledger/design.md`（本轮零改动）
- 任务仓根：`<workspace>/<worktree feat-model-usage-analyze>/`

## 0. 工作区快照（四必填 ①）

- 分支：`feat-model-usage-analyze`
- HEAD：`6448062db83c6a37f84efbc94dca185b3d48f467`
- 工作区：干净（`git status --short` 空，探针目录在 gitignore 内，`git check-ignore` 验证通过）

## 1. 结论汇总

| 编号 | 论据 | 分类 | 判定 | 实测/证据要点 |
|---|---|---|---|---|
| A1 | Electron 42 内置 Node 24.15.0 具备 DatabaseSync | 登记宿主实测事实 | 登记完成（仅案B 相关） | brief.md J2（L26）宿主已实测，本轮直接采用不重查 |
| A2 | 1M 行（≈233MB）流式 rebuild 估算 1.5–3s | 探针实测 | **PASS** | 实测 **1,239ms** @ 1M 行 / 219.0MiB（807k 行/s，176.8MB/s）；快于估算下限，偏差 <2×，方向有利 |
| A6 | 分位值数组内存上界 ~100MB@100× | 探针实测 | **PASS** | 强制 GC 后保留增量 **21.7MB**（值数组 720 个/180 万值/裸量 13.7MB + 分组累加器 21,600 组）；rebuild 期间瞬态峰值 79.3MB 亦低于上界 |
| A7 | runtime 单实例单写者 | 代码证据核实 | **PASS** | 单实例锁（main.ts:234）+ 每 app 单 supervisor（main.ts:275）+ start 串行化防 TOCTOU 双 spawn（runtime-supervisor.ts:181）+ main 侧唯一 spawn 点（process-control.ts:430）；残留场景与 design 登记预案一致 |
| A9 | groups=(day,prov,model,project)×~150B，rangeDays=90 ≈5.4MB@100× | 探针实测 | **PASS** | 21,600 组实测全响应 **4.75MiB**（4,980,622B），为估算的 0.88×；<10MB → 可接受，无需分页预案 |
| A11 | subagent 会话体量对 1GB 预算的影响 | 只读统计 + 外推 | 实测完成，**登记决策输入** | 当前 3,023 文件 / 383.5MB（prod jsonl 362.9MB 占 94.6%）；若二期入账并 100×，账本增量 ≈667MB（典型）/≈1.12GB（悲观），叠加主会话 233MB 后典型贴线、悲观超限 → 印证二期决策与「预算重验算」登记必要 |

FAIL 项：无。全部 6 条论据成立或完成登记。

## 2. 逐条详情

### A2 — 重建解析吞吐（PASS）

- **论据原文**（design.md 方案对比①）：「重建需全文件流式解析（1M 行估算 1.5–3s，D2 核实，论据 A2）」
- **探针**：`probes/probe-rebuild-memory.mjs`（`node --expose-gc` 运行；mkdtemp 自建临时目录 → 按 design 行 schema 生成 1,000,000 行合成 ledger.jsonl（m:t=1:1.5，字段 v/k/t/ts/d/p/m/pr/tl/du/th/tc/u/to，m 型逐字段锚 design 验算表典型列）→ `createReadStream`+`readline` 逐行 `JSON.parse` + 分组累加（模拟 rebuild）→ 计时 → finally 删临时目录）
- **命令**：`node --expose-gc probe-rebuild-memory.mjs`
- **关键输出**（原始全文见 `probes/a2-a6-a9-output.txt`）：

```
[A2] rows=1000000 m=400000 t=600000 parseErrors=0
[A2] avgRowBytes=228.6 fileBytes=229636972 (219.0 MiB) genMs=1092
[A2] rebuildMs=1239 linesPerSec=807238 throughputMBps=176.8 (claim: 1500-3000ms @ ~233MB)
[cleanup] removed /var/folders/.../usage-ledger-probe-d5NjWg exists=false
```

- **判定**：PASS。实测 1,239ms，低于估算区间下限 1.5s（对下限 0.83×、对上限 0.41×，均在 2× 内且方向有利）。合成行均宽 228.6B ≈ design 验算表典型 233B（偏差 2%），文件 219.0MiB ≈ 预算表 233MB 量级成立。
- **环境注记**：探针宿主 node v24.11.1（Electron 42 内置 Node 24.15.0 同 V8 大版本族，吞吐可迁移）；文件刚写完属温页缓存，冷盘读会加磁盘 I/O 时长，但同机 brief 实测冷扫口径（126MB/445ms ≈ 283MB/s，见上游指针）与本探针 176.8MB/s 同量级，1.5–3s 估算含冷读余量成立。

### A6 — 分位值数组内存上界（PASS）

- **论据原文**（design.md 非功能设计表）：「内存上界登记（in-memory 态 ~100MB@100×，含分组累加器与分位值数组）」
- **探针**：同 `probe-rebuild-memory.mjs`——rebuild 全程每 10 万行采样 `heapUsed`；并实际构建 design「内存态结构」所述分位值数组（per prov×model ×3 组：调用时长/思考字符/输出 token，48 组；per prov×model×tool ×1 组：工具时长，576 组；按 90 天×8 模型×6 provider×12 工具×5 项目合成 1M 事件分布）；rebuild 前/后强制 GC（`--expose-gc`）取保留增量。
- **关键输出**：

```
[A6] heapBaseMB=4.0 heapFinalMB=25.6 retainedDeltaMB=21.7 (gc-forced; claim upper bound ~100MB@100x)
[A6] valueArrays: count=720 values=1800000 rawMB=13.7 (8B/number)
[A6] accumulators: groups=21600
[A6] heapGrowthSamplesMB=57.4,33.4,33.5,67.4,35.4,69.2,32.5,57.2,63.3,79.3
```

- **判定**：PASS。保留态 21.7MB ≈ 上界声明的 1/4.6；裸值 1.8M 值 ×8B=13.7MB + 数组/Map/键串开销 ≈ 8MB，与理论一致。rebuild 期间未 GC 瞬态峰值最高 79.3MB，仍低于 100MB。~100MB 作为上界登记成立（近似分位结构重审触发线 >300MB 距离更远）。

### A7 — runtime 单实例单写者（PASS）

- **论据原文**（design.md 论据清单）：「确认 main spawn 单 runtime 子进程架构事实；若未来多实例同 data dir → 文件锁需求另登记」
- **核实命令**：

```bash
rg -n 'spawn.*runtime|fork\(' apps/electron/main packages/runtime/src/infra --glob '!**/__tests__/**'
rg -n "childProcess\.spawn|child_process.*spawn|spawn\(" apps/electron/main/supervisor/process-control.ts apps/electron/main/supervisor/runtime-supervisor.ts
rg -n "new RuntimeSupervisor" apps/electron/main --glob '!**/__tests__/**'
```

- **证据（文件:行号 + 原文摘录）**：

1. **双开防护——Electron 单实例锁**，`apps/electron/main/main.ts:227-237`：

```ts
// ── 单实例锁（integrity-hardening §3.2 D2d）───────────────────────
// 双开 = 两个实例并发 spawn runtime、并发读写同一数据目录，会命中「pi session 文件
// EEXIST 永久卡死」历史事故区（AGENTS.md 规则 6）。……whenReady guard
// 阻止其创建窗口 / spawn runtime。
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
}
```

2. **每 app 进程恰一个 supervisor**，`apps/electron/main/main.ts:275`：

```ts
const runtime = new RuntimeSupervisor()
```

（`rg "new RuntimeSupervisor" apps/electron/main --glob '!**/__tests__/**'` 唯一命中即本行，其余全在 test/ 下。）

3. **supervisor start 幂等 + 并发串行化（防 TOCTOU 双 spawn）**，`apps/electron/main/supervisor/runtime-supervisor.ts:181-190`：

```ts
   * 启动 runtime（幂等 + 并发串行化）。
   *
   * 时序：if child 活着 → 复用 → stop（清旧）→ findAvailablePort → spawn → writePortFile。
   * ……
   * 并发串行化（AM2，TOCTOU 双 spawn 从根源修复）：toggle 入口（restartForConfigChange）
   * 与启动链并发时，双方都可能通过幂等检查……→ 双 spawn 抢端口。修复 = promise 链串行队列：
```

4. **supervisor 唯一 spawn 调用点**，`runtime-supervisor.ts:292`：`const spawned = spawnRuntimeProcess(`
5. **main 侧唯一 runtime spawn 原语**，`apps/electron/main/supervisor/process-control.ts:430`：

```ts
  const child = spawn(cmd, args, spawnOptions)
```

- **多实例同 data dir 场景核查**：① prod 双开被单实例锁拦截（第二实例 quit + whenReady guard 禁 spawn）；② dev 实例数据目录按 worktree 隔离（`~/.taiji-dev/instances/<worktree>/`，`TAIJI_AGENT_DATA_DIR` 注入，`process-control.ts:414` 透传同 env）；③ 手动裸起 runtime 缺省落 dev 树根（C-proc-26），与实例目录不同路径——三条常态路径均无「两 runtime 同 data dir」。
- **判定**：PASS。runtime 子进程全链恰有一个存活实例（单锁 + 单 supervisor + start 串行化 + 单 spawn 点）；runtime 进程内派生的 pi/插件沙箱/终端子进程均非 runtime 实例、不写账本（账本唯一写者 = runtime 进程内 `services/usage/usage-ledger-store`，design ③ 层归属）。残余场景 = 人为显式把两个 runtime 的 `TAIJI_AGENT_DATA_DIR` 指向同一路径，此时文件锁需求成立——design 已按「若未来多实例同 data dir → 文件锁需求另登记」预留，与核实结论一致，无需改设计。

### A9 — WS 帧聚合响应上界（PASS，无需分页预案）

- **论据原文**（design.md 论据清单）：「groups=(day,prov,model,project) 组合数 × ~150B，rangeDays=90 时 ≈5.4MB@100×；超限预案=groups 分页或粒度降级（登记待 D2 定夺）」
- **探针**：同脚本——按 90 天×6 prov×8 model×5 project=21,600 组构建响应（groups 行 = 4 键字段 + 11 标量 metrics；另含 perModel(8 模型×12 工具×分位对象)/perDay(90)/perProvider(6)/totals/ingest 计数）JSON 序列化测字节。
- **关键输出**：

```
[A9] groups=21600 avgGroupRowBytes=229.9 groupsJsonBytes=4965522 (4.74 MiB)
[A9] fullResponseBytes=4980622 (4.75 MiB) incl perModel(8x12 tools)/perDay(90)/perProvider(6) (claim ~5.4MB; threshold 10MB)
```

- **判定**：PASS。全响应 4.75MiB ≈ 估算 5.4MB 的 0.88×（<2×）。**结论：<10MB 可接受，无需 groups 分页预案**；粒度降级预案可退役为「仅登记」。复核线登记：groups 行数 >50k 或响应 >10MB 时再启分页（按 100× 口径 21,600 组距该线 >2×）。

### A11 — subagent 会话体量（实测完成，登记决策输入）

- **论据原文**（design.md 论据清单/方案对比⑤）：「subagent 会话文件量大……其体量对 1GB 预算的影响未实测（论据 A11 登记 D2）」
- **探针**：`probes/probe-subagent-volume.mjs`（**只读**：readdir + stat，无任何写/删/改；扫 `~/.taiji/agent/subagents/` 与 `~/.taiji-dev/instances/*/agent/subagents/` 全部 72 个存在目标）
- **命令**：`node probe-subagent-volume.mjs`（原始全文 `probes/a11-output.txt`）
- **实测**：

| 目标 | 文件数 | 字节 | 其中 jsonl |
|---|---|---|---|
| prod `~/.taiji/agent/subagents/` | 1,247 | 368,487,513（351.3MiB） | 298 文件 / 362,899,439B（占总量 94.6%） |
| dev instances（71 个存在 `agent/subagents/`） | 1,776 | 15,001,206B（14.3MiB） | ≈348 文件 / 12.74MB；多数实例仅 1-2 个 41-125B 存根 |
| **合计** | **3,023** | **383,488,719B（365.7MiB）** | ≈646 文件 / ≈375.6MB |

- **外推（决策输入，两类口径分列）**：
  1. **源会话本体直推**（仅上界参考，1GB 预算对象是账本不是源会话）：383.5MB ×100 = **35.72GiB**，远超 1GB——说明「subagent 明细全量照搬入账」形态没有预算空间。
  2. **账本行口径外推**（真正影响预算的量）：按 brief 三节行密度（126MB 源 JSONL → 9,944 明细行 ≈ 12.7KB/行），prod subagent jsonl 362.9MB ≈ 28,600 明细行 ×100 = **≈2.86M 行**；按 design 验算表典型 233B/行 ≈ **667MB**、悲观 393B/行 ≈ **1.12GB**。叠加主会话账本 233MB（典型）→ 合计 ≈900MB 贴线（余量 1.11×）；悲观口径 ≈1.5GB 超限。
- **判定**：实测完成，数字入账。结论：design 的二期决策（G9 / 方案对比⑤案A）被实测支持——subagent 体量对 1GB 预算是**一级影响项**，二期入账时必须重验算预算（design「待用户裁决清单」第 2 条「预算重验算」的必要性被证实）。dev 实例侧 14.3MiB 为噪音量级，非决策变量。

### A1 — node:sqlite DatabaseSync 可用性（登记宿主实测事实）

- **登记**：宿主已实测 Electron 42 内置 Node 24.15.0 `node:sqlite` `DatabaseSync` 可用。上游指针：`.run/tree-plant/usage-ledger/brief.md` L26（J2）「node:sqlite 可用（Electron 42 内置 Node 24.15.0 有 DatabaseSync）但暂不采用」。按分工直接采用，本轮未重查。仅案B 相关；案A（选定）零依赖此事实。

## 3. 上游结论指针（四必填 ②）

已实测、本轮直接采用不重查（`.run/tree-plant/usage-ledger/brief.md`）：

- 第三节：冷全量扫描 **445ms**@126MB（L43）、前端聚合 **1ms**@1 万行（L45）、明细事件行 **9,944** 行（L41）、宿主原型序列化 **140B/行**（design 验算表引）
- 宿主已验 **node:sqlite OK**（L26，J2）
- runtime 单实例 spawn 本轮核实（A7，见上）

## 4. 相邻分工边界（四必填 ③）

- 本轮只产出：本核实记录 + `probes/` 下 2 个探针脚本与 2 份原始输出。设计文档零改动（`git status` 干净复核）。
- FAIL 登记 = 0 条，无修复决策移交；A11 外推数字与 A9 分页复核线为**决策输入**，采纳与否归宿主裁决。
- 未向用户提问（授权托管）。

## 5. 等待方式（四必填 ④）

探针 1（生成 233MB + rebuild + 帧序列化）实际耗时 ≈25s（gen 1,092ms + rebuild 1,239ms + 响应构建），未超 60s，随启动回合内联完成；临时目录 mkdtemp 自建、finally 强制清理（输出 `exists=false` 复核）。

## 6. 数据安全红线遵守声明

- `~/.taiji` 与 `~/.taiji-dev` 全程只读（A11 探针仅 `readdirSync` + `statSync`，无写/删/改路径）。
- 探针临时文件全部落 `os.tmpdir()` 下 mkdtemp 目录，结束时 `rmSync(recursive)` 删除并复核不存在。
- 探针脚本与原始输出落 `.run/tree-plant/usage-ledger/probes/`（`git check-ignore` 验证在 ignore 内）。

## 7. 探针资产清单

| 文件 | 内容 |
|---|---|
| `probes/probe-rebuild-memory.mjs` | A2+A6+A9 联合探针（合成 1M 行账本 → rebuild 计时/堆采样/分位值数组 → WS 帧序列化；mkdtemp 自建自删；种子化 PRNG 可复现） |
| `probes/a2-a6-a9-output.txt` | 探针 1 原始输出 |
| `probes/probe-subagent-volume.mjs` | A11 只读体量统计（readdir+stat，零写入） |
| `probes/a11-output.txt` | 探针 2 原始输出（72 目标逐项明细） |
| `d2-cluster2-env.md` | 本核实记录 |
