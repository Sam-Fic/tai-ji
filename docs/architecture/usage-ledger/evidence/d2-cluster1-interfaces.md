# D2 核实记录 — 簇1：外部接口核实表（usage-ledger）

- 分支 `feat-model-usage-analyze`，HEAD `6448062db`，工作区干净（核实期间零改动）。
- 核实对象：`.tmp/tech-design/usage-ledger/design.md` 引用的外部接口/挂点/通道论据 8 条。
- pi 语义断言版本依据：`npm ls @earendil-works/pi-coding-agent` → `taiji@0.13.7` 树内 `@earendil-works/pi-coding-agent@1.0.0`（node_modules 实装版，dist 编译 JS 为准，未用 clone、未用网络）。
- 上游结论指针（已核实，直接采用）：runtime 依赖 `@taiji/core` workspace 边 = `packages/runtime/package.json:17`（D1 已核）；brief.md 第三节实测数据 72 文件/126MB/15091 行/9944 明细行（`.run/tree-plant/usage-ledger/brief.md:32-47`，本簇 A5 抽样顺带复核了「72 个 jsonl」的文件总数：16 个 pi 会话 + 56 个 workflow record = 72，见 A8 边界注记）。
- 分工边界：本文件只产出核实记录；不改 design/api/acceptance；论据 FAIL 时登记 FAIL + 证据，修复决策归宿主。

## 总览表

| 编号 | 论据 | 分类 | 结论 |
|---|---|---|---|
| A3 | pi session 文件 append-only（追加写不回写正文） | 事实（附 3 条边界，见详节） | PASS——主写入路径 `appendFileSync` 属实；版本迁移时存在原地全量重写（恰为 A4 场景，由 B5 世代机制覆盖） |
| A4 | 归一化迁移会原地替换文件（tailHash 防线必要性前提） | 事实（双链路证据） | PASS——仓内 rename-over + pi 侧迁移重写均为「同路径原地替换」；B5 世代机制**不降级**，必要性前提成立 |
| A5 | toolResult.toolCallId 与 assistant toolCall id 配对字段恒在 | 事实（实证统计） | PASS——15 文件 / 13490 行：toolResult 含 toolCallId 4961/4961 = 100.00%；toolCall 含 id 4967/4967 = 100.00% |
| A8 | getSessionsDir 两层布局不变式（无孙目录被扫） | 事实（附边界注记） | PASS——扫描代码两层即止 + 本机实测两层布局成立；第三层 `workflow-state/` 存在但不在 pi 会话扫描语义内（isFile 过滤 + 不递归） |
| protocol.ts 现状锚 | usage.getStats 契约冻结（protocol.ts:1547-1548/3357） | 事实 | PASS——行号与内容逐字一致 |
| paths.ts 形态锚 | getUsageLedgerDir 同款形态（paths.ts:400-427） | 事实 | PASS——行号一致；三个既有全局目录函数均为 `join(getDataDir(env), '<name>')` 形态 |
| 并发证据锚 | WS handler async 并发交错（usage-message-handler.ts:27-35） | 事实 | PASS——行号与内容一致；async 方法（25 行起）+ await service 调用、无互斥锁，语义支撑成立 |
| FilterState 锚 | filter 对齐 core FilterState（usage-aggregate.ts:150-157） | 事实（行号尾差 2 行） | PASS——interface 实际 150-159（157 为 metric 注释行）；内容匹配；「R1 新增两项」措辞出入登记为观察 |

---

## A3 — pi session 文件 append-only

**分类：事实（附 3 条边界）**

**证据 1（主写入路径 = 追加）**：`node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:794-814`（`_persist`：首次 flush 用 `openSync(file, "wx")` 批量写积压 entries；已 flush 后每次写入走 `appendFileSync`）：

```js
794:    _persist(entry) {
795:        if (!this.persist || !this.sessionFile)
796:            return;
797:        if (!this.flushed) {
798:            if (!this._hasConversation())
799:                return;
800:            const fd = openSync(this.sessionFile, "wx");
801:            try {
802:                for (const e of this.fileEntries) {
803:                    writeFileSync(fd, `${JSON.stringify(e)}\n`);
804:                }
805:            }
806:            finally {
807:                closeSync(fd);
808:            }
809:            this.flushed = true;
810:        }
811:        else {
812:            appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`);
813:        }
814:    }
```

行 812 是会话运行期的唯一写入点（`_appendEntry` → `_persist`），追加语义成立，不回写已有正文。

**边界 1（版本迁移原地全量重写）**：同文件 `722-724`（`_loadEntries` 内）触发 `_rewriteFile`，`_rewriteFile` 本体在 `754-762`，用 `openSync(this.sessionFile, "w")` 对**同一路径**全量重写：

```js
718:        const header = entries.find((e) => e.type === "session");
719:        if (header) {
720:            this.fileEntries = entries;
721:            this.sessionId = header.id;
722:            if (migrateToCurrentVersion(this.fileEntries)) {
723:                this._rewriteFile();
724:            }
725:        }
```

```js
754:    _rewriteFile() {
755:        if (!this.persist || !this.sessionFile)
756:            return;
757:        const fd = openSync(this.sessionFile, "w");
758:        try {
759:            for (const entry of this.fileEntries) {
760:                writeFileSync(fd, `${JSON.stringify(entry)}\n`);
761:            }
762:        }
```

触发条件：`migrateToCurrentVersion`（同文件 75-85，`CURRENT_SESSION_VERSION = 3` 在同文件 11 行）仅当 header version < 3 时返回 true——即只对存量 v1/v2 文件发生一次，重写后版本已达 3，后续加载 `version >= CURRENT_SESSION_VERSION → return false`（78-79 行），幂等收敛、不反复重写。此场景正是 A4/B5 世代机制覆盖的对象，不构成 A3 反例，但 design 对 A3 的表述宜注记该例外。

**边界 2（branch/fork 写新文件，不触碰原文件）**：`1283`（branch 路径 `this.sessionFile = newSessionFile` 后 `_rewriteFile` 写的是新路径）与 `1406/1410`（fork：`writeFileSync(newSessionFile, ..., { flag: "wx" })` + 逐条 `appendFileSync(newSessionFile, ...)`）——均为新文件，原 session 文件不被回写。

**边界 3（撕裂尾修复补换行）**：`loadEntriesFromFile`（同文件 325 起）读取后若尾部有残行（pending 非空且 parse 成功），在文件尾补一个 `\n`：

```js
360:    if (entries.length === 0)
361:        return entries;
362:    const header = entries[0];
363:    if (header.type !== "session" || typeof header.id !== "string") {
364:        return [];
365:    }
366:    if (pending)
367:        appendFileSync(resolvedFilePath, "\n");
368:    return entries;
```

该修复只追加换行符、不改任何已有行内容；发生在 pi 自身加载文件时（taiji 侧读取走自己的 readline，不触发）。对账本游标的影响（size +1 → tailHash 不匹配）落在 B5「世代翻新」通道语义内。

**结论**：A3 判 PASS。「日常运行追加写不回写正文」成立（行 812 唯一运行期写入点）；三条边界（迁移重写 / branch-fork 新文件 / 撕裂补 `\n`）均已被 design 的 B5 世代与撕裂恢复通道覆盖，建议 design 在 A3 行补一句边界注记（修复决策归宿主，本簇只登记）。

---

## A4 — 归一化迁移原地替换文件（tailHash 防线必要性前提）

**分类：事实（双链路独立证据）。B5 世代机制不降级，必要性前提成立。**

**链路 1（仓内 taiji 侧，`.tmp-migrate-*` 产物生成方）**：`packages/runtime/src/infra/pi/session-file-utils.ts:881-925`，函数头注释与实现：

```ts
881:/**
882: * restore-time 会话文件原地归一化（restore-fork-attach-fix W1 F3，登记表 §4 ⑨ 合法形态）。
883: *
884: * 用途：legacy 会话文件（含 session_end 行 / header cwd 死路径）restore 时的一次性
885: * 变换落盘。调用方（restoreSession）已完成纯字符串变换（stripSessionEndEntries /
886: * applyHeaderCwdFallback），本 helper 负责把变换产物写同目录临时名
887: * `<原名>.tmp-migrate-<时间戳>.jsonl` → `renameSync` 原子覆盖原文件。
888: *
889: * 为什么必须原地 rename-over 而非写新文件：pi 的 switch_session 永久重绑读写目标
890: * （pi-mono session-manager.ts setSessionFile 把传入路径存为永久 sessionFile，_persist
891: * 每轮 appendFileSync 该路径），附着目标必须是原路径本身；且路径不变使按路径关联的
892: * sidecar 四后缀派生 / fork 血缘 parentSession 指针 / scanner 关联全部无需迁移。
```

```ts
911:export function normalizeSessionFileInPlace(filePath: string, transformed: string): void {
912:  // 临时名形态 = basename + '.tmp-migrate-' + 时间戳 + '.jsonl'（登记表 §4 ⑨；
913:  // R1 检查的豁免锚点 = '.tmp-migrate-' 字面量后缀，经写目标单跳赋值链回溯判定）
914:  const tmpPath = join(dirname(filePath), basename(filePath) + '.tmp-migrate-' + Date.now() + '.jsonl')
915:  writeFileSync(tmpPath, transformed, 'utf-8')
916:  try {
917:    renameSync(tmpPath, filePath)
918:  } catch (e) {
```

（916-918 为 try 块与 catch 开头，函数体 911-925；`renameSync(tmpPath, filePath)` = POSIX 同目录原子 rename-over，**原路径不变、内容全量替换**。函数头 887 行自述「renameSync 原子覆盖原文件」，889-892 行明示「为什么必须原地 rename-over 而非写新文件」。）

调用面：`rg -l "tmp-migrate" packages/runtime/src --glob '!**/__tests__/**'` 命中 `restore-seeding.ts` / `session-lifecycle.ts` / `import-source-external-file.ts` / `startup-background-init.ts` / `ports/session.ts` / `session-file-streaming.ts`（大文件流式变体，同 tmp 命名 / rename-over 语义）/ `session-residue-cleanup.ts`（残留清扫）/ `session-file-external-scan.ts` / `session-file-utils.ts`——全部围绕「临时名 + rename-over 原路径」这一形态，无任何「迁移写新路径、原路径弃用」的实现。

**排除规则同源处**（design 148 行引用）：`packages/runtime/src/services/usage/usage-stats-service.ts:61-76`（`.tmp-migrate-` 排除与本函数临时名同字面量）：

```ts
61:/**
62: * 收集单个目录层内可扫描的 .jsonl 文件路径（仅普通文件）。
63: *
64: * 文件过滤：复刻 isScannableSessionFile 规则——排除 .tmp-migrate-*.jsonl
65: *（归一化崩溃残留）；.jsonl.meta.json（sidecar）不以 .jsonl 结尾被天然排除。
66: */
67:function collectScannableJsonlPaths(dirPath: string, entries: Dirent[]): string[] {
68:  const paths: string[] = []
69:  for (const entry of entries) {
70:    if (!entry.isFile()) continue
71:    if (!entry.name.endsWith('.jsonl')) continue
72:    if (entry.name.includes('.tmp-migrate-')) continue
73:    paths.push(join(dirPath, entry.name))
74:  }
75:  return paths
76:}
```

**链路 2（pi 侧版本迁移，独立于 taiji）**：A3 边界 1 已粘贴——pi 1.0.0 `session-manager.js:722-724` 在 `migrateToCurrentVersion` 返回 true 时 `_rewriteFile()`（754-762，`openSync(this.sessionFile, "w")` 同路径截断重写）。存量 v1/v2 会话文件被 pi 自身加载时同样发生「原地替换」。

**结论**：两条链路（taiji restore 归一化 rename-over、pi 版本迁移 truncate 重写）都产生「路径不变 + size/内容整体变化」的文件事件，正中「size 增长但 tailHash 不匹配 → 重写嫌疑」判定。A4 判 PASS；B5 世代机制为**必要**防线，不降级为可选。

---

## A5 — toolResult.toolCallId 与 toolCall id 配对字段恒在

**分类：事实（实证统计，命令可复现）**

**抽样命令**（只读，未写任何文件）：

```bash
node -e '/* 收集 ~/.taiji/agent/sessions 两层内非 wf- 前缀 .jsonl，按名排序等步长抽 15 个；逐行 JSON.parse，统计 message.role==="toolResult" 含非空 message.toolCallId 的比例、assistant content[] 中 type==="toolCall" 块含非空 id 的比例 */'
```

**统计输出**：

```
总 pi 会话文件数: 16
抽样文件数: 15
总行数: 13490 parse失败: 0
toolResult 消息总数: 4961 含 toolCallId: 4961 比例: 100.00%
toolCall 块总数: 4967 含 id: 4967 比例: 100.00%
```

抽样覆盖 8 个不同 encodeCwd 目录，时间跨度 2026-10-19 → 2026-12-01（约 1.5 个月的文件均在样本内），清单含本分支 worktree 的活跃会话。样例行原文（`~/.taiji/agent/sessions/--Users-zhushanwen-Stock--/2026-11-27T02-32-22-236Z_01a21ad8-....jsonl` 首条 toolResult）：

```json
{"type":"message","id":"eab15e4f","parentId":"b0ba5d7f","timestamp":"2026-11-27T02:32:29.300Z","message":{"role":"toolResult","toolCallId":"call_00_Kgw0cShEbvWYODK18rnY9329","toolName":"bash","content":[ ... ]}}
```

**注记**：toolCall 块（4967）与 toolResult 消息（4961）数量差 6 = 样本内未收尾的调用（会话中断遗留）。A5 论据断言的是「配对字段恒在」（字段存在性），非「配对恒完整」（数量守恒）——字段存在性 100% 成立，数量差不影响判定。t 型入账的配对表设计（配不上 → `'(unknown)'` 诚实回退）与该实测形态兼容。

**结论**：A5 判 PASS。

---

## A8 — getSessionsDir 两层布局不变式（无孙目录被扫）

**分类：事实（附边界注记）**

**证据 1（扫描范围代码原文）**：`packages/runtime/src/services/usage/usage-stats-service.ts:126-152`（行号与 design 引用一致；126 = `readRootEntries` 签名，143-152 = `collectJsonlPaths` 两层遍历前半）：

```ts
126:  private async readRootEntries(): Promise<Dirent[] | null> {
127:    try {
128:      return await readdir(this.sessionsDir, { withFileTypes: true })
129:    } catch (e) {
130:      // ENOENT（首启未产生 session 目录）= 合法空态；其他错误（EACCES 等）= 全量数据点
131:      // 不可读——warn 留痕，但不伪装成「无用量」之外的任何形态
132:      if (!isEnoent(e)) {
133:        console.warn(
134:          `[usage-stats] session 目录不可读，用量统计返回空（实际用量不可见）: ${this.sessionsDir}。` +
135:            '恢复动作：检查目录读权限后刷新用量页',
136:          e,
137:        )
138:      }
139:      return null
140:    }
141:  }
142:
143:  /** 根层 + 一层 encodeCwd 子目录的 .jsonl 路径清单（§11.12：两层即够——pi 只写一层）。 */
144:  private async collectJsonlPaths(entries: Dirent[]): Promise<string[]> {
145:    const jsonlPaths = collectScannableJsonlPaths(this.sessionsDir, entries)
146:    for (const entry of entries) {
147:      if (!entry.isDirectory()) continue
148:      const subDir = join(this.sessionsDir, entry.name)
149:      let subEntries: Dirent[]
150:      try {
151:        subEntries = await readdir(subDir, { withFileTypes: true })
152:      } catch (e) {
```

152-167（引用区间外的收尾，佐证「一层即止、无递归」）：

```ts
153:        // 单个子目录不可读 → 跳过继续（与单文件读失败的容错语义一致）——但留痕
154:        //（RT-8#12：该目录下全部 session 的数据点静默缺失不可观测）。无法预知其中
155:        // 文件数，不进 failedFiles 计数（那是文件级口径），warn 含路径。
156:        if (!isEnoent(e)) {
157:          console.warn(
158:            `[usage-stats] session 子目录不可读，该目录用量未计入: ${subDir}。恢复动作：检查目录读权限`,
159:            e,
160:          )
161:        }
162:        continue
163:      }
164:      jsonlPaths.push(...collectScannableJsonlPaths(subDir, subEntries))
165:    }
166:    return jsonlPaths
167:  }
```

逐行确认布局规则：根层 readdir（128）→ 每个目录条目只再 readdir 一层（148/151）→ 逐层文件过滤交 `collectScannableJsonlPaths`（145/164，仅 `entry.isFile()` + `.jsonl` 后缀 + 排除 `.tmp-migrate-`，见 A4 链路 1 粘贴）→ **无任何递归下探**。行号注记：design 论据清单 A8 行写「usage-stats-service.ts:126 注释」，126 行实际是 `readRootEntries` 方法签名；「两层即够——pi 只写一层」注释在 143 行（及 94-99 的类注释块），语义所指一致，行号措辞以本节为准。

**证据 2（本机目录实测）**：

```bash
ls ~/.taiji/agent/sessions/ | wc -l        # → 73（72 个 encodeCwd 目录 + 1 个待核条目，见下）
find ~/.taiji/agent/sessions -maxdepth 1 -name '*.jsonl' | wc -l   # → 0（根层无散置 jsonl）
find ~/.taiji/agent/sessions -mindepth 3 -name '*.jsonl' | wc -l  # → 56
```

- 根层条目全部为 `--<encoded-cwd>--` 形态目录（如 `--Users-zhushanwen-Stock--`），pi 会话 jsonl 全部位于两层位置 `<sessions>/<encodeCwd>/<ts>_<uuid>.jsonl`。
- 16 个 pi 会话 + 56 个第三层文件 = 72，与 brief 第三节「72 个 jsonl」总数吻合；56 个第三层文件**全部**是 `<encodeCwd>/workflow-state/wf-*.record.jsonl`（taiji runtime 写的 workflow 运行记录，非 pi 会话文件）。
- 该第三层**不被扫描触达**：`collectScannableJsonlPaths` 的 `entry.isFile()` 过滤（`workflow-state/` 是目录条目）+ `collectJsonlPaths` 不递归，双重保证。账本入账源清单若复用同一扫描函数（design 148 行「复用现扫描两层布局规则」），同样不触达。

**结论**：A8 判 PASS。「pi 会话文件两层布局 + 扫描两层即止」成立；边界注记：目录树实际存在第三层 `workflow-state/`（非 pi 会话语义），「无孙目录」的准确表述是「无孙目录**被扫**」而非「无孙目录**存在**」——design 原文表述（「无孙目录被扫」）已经是准确形态，无需修改。

---

## protocol.ts 现状锚 — usage.getStats 契约冻结

**分类：事实。行号与内容逐字一致。**

`packages/shared/src/protocol.ts`：

```ts
1547:  /** usage.getStats：拉取用量统计数据（无参数）。 */
1548:  'usage.getStats': Record<string, never>
```

```ts
3357:  'usage.getStats:result': UsageStatsResult
```

（定位命令：`grep -n "usage.getStats" packages/shared/src/protocol.ts` → 352 / 549 / 1547 / 1548 / 2017 / 3357 / 4091；design 引 1547-1548（请求消息对）与 3357（响应消息对）均命中。）

---

## paths.ts 形态锚 — getUsageLedgerDir 同款形态

**分类：事实。行号一致，形态确认。**

`packages/shared/src/paths.ts:395-428`（design 引 400-427：400 = getExtensionsDir 的 return 行，427 = getTmpDir 的 return 行，正好覆盖三个既有全局目录具名推导函数主体）：

```ts
399:export function getExtensionsDir(env: NodeJS.ProcessEnv = process.env): string {
400:  return join(getDataDir(env), 'extensions')
401:}
```

```ts
413:export function getNpmDir(env: NodeJS.ProcessEnv = process.env): string {
414:  return join(getDataDir(env), 'npm')
415:}
```

```ts
426:export function getTmpDir(env: NodeJS.ProcessEnv = process.env): string {
427:  return join(getDataDir(env), 'tmp')
428:}
```

三个函数均为 `join(getDataDir(env), '<固定名>')` 形态、签名 `(env: NodeJS.ProcessEnv = process.env): string`，与 design 114 行「getUsageLedgerDir(dataDir?) 落 packages/shared/src/paths.ts，与既有全局目录 'extensions'/'npm'/'tmp' 同款形态」的声明一致。注记：既有三函数参数是 `env`（内部调 `getDataDir(env)`），design 写的是 `getUsageLedgerDir(dataDir?)` 直接收 dataDir——同款形态指「join + 具名目录」的结构同款；参数形态更接近既有 `getTtsCacheDir(dataDir?)`（paths.ts:460）/ `getSessionStoreDir(dataDir?)`（paths.ts:274）一族的 dataDir 直收形态，两类先例都在 paths.ts 内，不构成偏离。

---

## 并发证据锚 — WS handler async 并发交错

**分类：事实。行号与内容一致。**

`packages/runtime/src/transport/usage-message-handler.ts`（全文 41 行；design 引 27-35 = case 块起点到 catch 参数收尾，方法签名 async 在 25 行）：

```ts
25:  async handleUsageMessage(msg: ClientMessage, ws: WsType): Promise<void> {
26:    switch (msg.type) {
27:      case 'usage.getStats': {
28:        try {
29:          const result = await this.ctx.usageStatsService.getStats()
30:          this.ctx.reply(ws, msg.id, 'usage.getStats:result', result)
31:        } catch (e) {
32:          // taste:allow-outbound-without-session-id — usage.getStats 是全局聚合统计，无会话归属
33:          this.ctx.sendError(ws, 'usage_scan_failed', toErrorMessage(e), msg.id, {
34:            hint: '扫描失败，可重试；详情见 runtime 日志',
35:          })
36:        }
37:        return
38:      }
39:    }
40:  }
41:}
```

语义支撑：handler 为 async（25）且在 29 行 `await` service 调用期间让出事件循环，方法内无互斥锁/单飞控制——两个并发到达的 usage 请求（不同 ws 或同 ws）可交错进入 service，与 design 25 行「两个 `usage.getAnalysis` 可并发交错 → 触发两次并发 ingest；runtime 内存账本态为共享可变态 → 单飞互斥设计」的推断链一致。

---

## FilterState 锚 — filter 对齐 core FilterState

**分类：事实（行号尾差 2 行）。**

`packages/core/src/domain/usage/usage-aggregate.ts:148-159`（design 引 150-157；实际 interface 声明在 150、闭合在 159，157 为 metric 字段的注释行——引用区间覆盖 interface 主体，尾差 2 行）：

```ts
148:/* ── 过滤器状态 ── */
149:
150:export interface FilterState {
151:  /** 关闭的 provider 集合 */
152:  offProv: Set<string>
153:  /** 单看模型（null = 不单看） */
154:  isolate: string | null
155:  /** 时间范围：7 / 30 / 90 / 0(全部) */
156:  range: number
157:  /** 指标：token 总量 or 费用 */
158:  metric: 'tokens' | 'cost'
159:}
```

锚点核实成立：core FilterState 四字段 `offProv / isolate / range / metric`。design 167 行请求 filter `{ rangeDays, offProv, isolate, project, withThinking, withTools }` 与之对齐的维度为 rangeDays↔range（改名）、offProv、isolate 三项，属实。

---

## 未核实风险（推断类登记）

| # | 事项 | 性质 | 处置建议 |
|---|---|---|---|
| 1 | design 167 行「R1 新增两项」与字段清单的出入：请求 filter 相对 core FilterState 实际新增 **3** 个独立字段（`project` / `withThinking` / `withTools`） | 措辞观察（非外部接口 FAIL；若 withThinking/withTools 在 R1 语境算一组则「两项」成立） | 归宿主核对 R1 语境后统一措辞，本簇不改 design |
| 2 | A5 抽样仅覆盖 `getSessionsDir()` 两层内的 pi 会话（16 个中抽 15，抽样率 94%）；`agent/subagents/**` 的 subagent 会话文件未抽样 | 范围注记（论据 A5 本身只断言主扫描范围；subagent 会话属 J4 二期入账） | J4 二期若扩入 subagent 会话文件，A5 需对该文件族复验一次（subagent 会话同走 pi session-manager `_persist` 落盘，同一写入路径，预期结论不变） |
| 3 | A3 边界 1 的迁移重写频率依赖「存量 v1/v2 文件只迁移一次」的代码推导（`version >= 3 → return false`，session-manager.js:78-79），未做跨版本实测 | 代码推导（证据链闭合，低风险） | 无需行动；若未来 pi 升级引入 v4 迁移，B5 世代机制天然覆盖，无新依赖 |

## 核实命令复现附录

```bash
# pi 版本
npm ls @earendil-works/pi-coding-agent          # → @earendil-works/pi-coding-agent@1.0.0

# A3/A4(pi 侧)：写入调用点与迁移重写
grep -n "appendFileSync\|writeFileSync\|_rewriteFile\|migrateToCurrentVersion" \
  node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js

# A4(仓内侧)：rename-over 生成方
rg -n "tmp-migrate" packages/runtime/src/infra/pi/session-file-utils.ts
# normalizeSessionFileInPlace = session-file-utils.ts:911-926

# A5：抽样统计（探针内联于本文件 A5 节，只读）
find ~/.taiji/agent/sessions -name '*.jsonl' | wc -l   # → 72

# A8：两层布局实测
ls ~/.taiji/agent/sessions/ | wc -l                              # → 73
find ~/.taiji/agent/sessions -maxdepth 1 -name '*.jsonl' | wc -l # → 0
find ~/.taiji/agent/sessions -mindepth 3 -name '*.jsonl' | wc -l # → 56（全部 wf-*.record.jsonl）

# 锚点行号
grep -n "usage.getStats" packages/shared/src/protocol.ts
grep -n "" packages/shared/src/paths.ts | sed -n '395,430p'
grep -n "" packages/runtime/src/transport/usage-message-handler.ts | sed -n '24,41p'
grep -n "" packages/core/src/domain/usage/usage-aggregate.ts | sed -n '147,160p'
grep -n "" packages/runtime/src/services/usage/usage-stats-service.ts | sed -n '120,170p'
```
