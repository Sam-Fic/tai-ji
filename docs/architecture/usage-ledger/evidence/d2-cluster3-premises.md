# D2 核实记录——簇3：方案前提（usage-ledger）

核实者：深评角色核实者（tree-plant D2 簇3）。只核实登记，不修改设计；矛盾登记见「发现汇总」，修复决策归宿主；未向用户提问。结束回合即交付。

## 四必填登记

1. **工作区快照**：分支 `feat-model-usage-analyze`，HEAD `6448062db`，`git status --porcelain` 空输出（干净）。已核实。
2. **上游结论指针（已核实，直接采用）**：
   - runtime→core 依赖边：`packages/runtime/package.json:17`（本次顺手复核确认，第 17 行原文 `"@taiji/core": "workspace:*"`）。
   - brief 三节实测数据（冷全量扫描 445ms、9,944 明细行、聚合 1ms@1万行、宿主原型序列化 140B/行）——直接采用，不重验。
   - design.md 方案对比②已正面处理分位数数学——本次专项核对其论证是否有漏洞，结论见前提3。
3. **相邻分工**：只产出本核实记录；未改任何设计文档与代码。
4. **等待方式**：结束回合即交付。

---

## 前提1（A10）：现 scanFile 分片缓存 (mtimeMs,size) 双键与游标增量的行为边界兼容

- **论据**：设计增量判定第 1 步（双键一致→跳过）与现分片缓存命中语义等价；两个边界组合设计有对应处置。
- **分类**：源码事实 + 设计文本比对 → **PASS**。
- **证据**：

`packages/runtime/src/services/usage/usage-stats-service.ts:13-14`（缓存策略头注释）：

```
 * 缓存策略：per-file 分片 (mtimeMs, size) 双键（D9）——append-only 场景下
 * mtime 不变但 size 变仍能 miss。
```

`usage-stats-service.ts:195-202`（双键命中判定处原文）：

```ts
      if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        rows.push(...cached.rows)
        skippedLines += cached.skippedLines
        if (cached.failed) failedFiles++
        sessionCount++
        continue
      }

      // 变化/新增文件：重读
      const shard = await this.scanFile(filePath, fileStat)
```

design.md「入账链路·增量判定」原文（游标 per fk = `{g, offset, tailHash}`）：

```
1. stat (mtimeMs,size) 与游标记录一致 → 跳过；
2. size 增长 → 读 offset-64 起 64 字节算哈希对比 tailHash：匹配=真追加 → 只解析 offset 之后字节；不匹配=重写嫌疑 → g+1、offset 归零全文件重解；
3. size 缩小或 mtime 变 + 上述不符 → 同 2 后半（g+1 全重解）；
4. 文件消失 → 剪游标条目（账本行不动，G2/B6）。
```

- **语义等价核对**：现实现缓存命中谓词是**双键全等**（`mtimeMs === && size ===`）才跳过，任一键不等即 `scanFile` 全量重读——注意不是字面上的「size 不变即跳过」（该表述为简写，本记录在此修正为精确谓词）。设计增量判定第 1 步「stat (mtimeMs,size) 与游标记录一致 → 跳过」与现谓词**逐字等价**（同为双键全等）。设计把「不等」细分为「size 增长 + tailHash 命中 → 增量」与「否则 → 世代翻新全重解」，是现全量重读语义的**精化而非偏离**，跳过语义等价成立。
- **边界组合处置核对**：
  - **size 不变、mtime 变**：现状 = 双键不等 → 全量重读；设计步骤 3 显式覆盖（mtime 变 → g+1 全文件重解）。两边都不跳过，行为对齐。代价注记：纯 touch（内容不变仅 mtime 变）触发的全重解会把整文件行以新世代重复追加账本——统计正确性不受影响（k 含 g、聚合按当代 g 过滤，见前提2③），仅账本体积代价；设计 A10 自注「该组合罕见」且 B2 fixture 覆盖该组合。
  - **size 变、mtime 不变**：现状 = 双键不等 → 全量重读（头注释 :13-14 明说双键存在的理由正是防「mtime 不变但 size 变」漏检）；设计步骤 2 覆盖（size 增长 → offset-64 起 64 字节 tailHash 比对 → 命中即真追加 → 只解析增量字节）。设计比现状精化，兼容。

---

## 前提2：去重键 k=`${fk}:${g}:${lineNo}` 可行性

- **论据**：① sha256 可从 node:crypto 直接出；② 重建时可从账本行键反推 per-fk 最大 lineNo；③ 世代翻新后同 lineNo 不同 g 不冲突。
- **分类**：源码事实 + 逻辑自洽核对 → **PASS（② 附 1 条 WARN，见发现汇总 #1）**。

### ① sha256 直接可出 → PASS

`packages/subagent-core/src/orchestration/canonical-json.ts:40-42`（packages 内既有用法原文）：

```ts
/** canonical 形态的 SHA-256 哈希（十六进制，64 字符）——回放一致性比对的键形态。 */
export function canonicalJsonHash(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}
```

16-hex 截断同形先例（与 fk「源文件相对路径 16-hex sha256」同构：sha256 → hex → 截 16 字符）：

`packages/zcode-subagent-cli/src/session-channel.ts:54` + `:79-85`：

```ts
const WORKSPACE_KEY_HASH_CHARS = 16;
...
  return (
    "ws-" +
    createHash("sha256")
      .update(workspacePath)
      .digest("hex")
      .slice(0, WORKSPACE_KEY_HASH_CHARS)
  );
```

碰撞量级：16 hex = 64 bit；按设计游标规模 7,200 源文件计，生日碰撞概率 ≈ 7200²/(2·2⁶⁴) ≈ 1.4e-12，可忽略。

### ② 重建反推 per-fk 最大 lineNo → 机械可行；「落盘顺序」段单一世代崩溃窗内自洽；跨世代读法欠明确（WARN）

design.md「入账链路·落盘顺序」原文：

```
**落盘顺序**：先追加 ledger 行，再原子写 cursors.json。崩溃窗口分析：行已追加、游标未更新 →
重启重建从账本行键得出 per-fk 最大 lineNo → 重扫按「行号 ≤ 已入账最大行号」跳过追加 → 不双计；
行追加半截 → 撕裂尾恢复（下节）。即**游标可从账本内容重建**，两文件无强一致需求，这是案A 可靠性
的根基（方案对比①）。
```

design.md「重启恢复（rebuild）」原文（关键词处）：

```
重建内存聚合态 + per-fk 最大 lineNo 索引 + 文件尾偏移
```

- **k 解析可行性**：fk 为 16-hex（不含冒号）、g 与 lineNo 均为十进制数字 → k 恰为 3 段冒号分隔字符串，split 后按首段分组、对 (g, lineNo) 取 max 无解析歧义。机械可行成立。
- **自洽性核对（所分析的崩溃窗内）**：「行已追加、游标未更新」窗口内无世代变更在途（g 递增伴随游标写入），账本内该 fk 的未入账行与游标同世代；追加只增行号（依赖源文件 append-only，论据 A3，归其他簇），重扫「行号 ≤ 已入账最大行号」跳过追加、大于阈值补追加，不双计成立。该段逻辑在**单一世代前提下自洽**。
- **WARN（欠明确，非前提否定）**：「per-fk 最大 lineNo 索引」未写明世代 scoping。账本跨世代存行（B5 世代翻新后旧世代行保留在档）时，按字面**跨世代**取 per-fk max 会把旧世代最大行号当跳过阈值。具体丢失场景：
  1. fk F 曾为世代 g=1、5000 行（旧世代行在账本）；后被原地重写（B5），当代 g=2 全重解 1200 行，游标正常写为 (g=2, 1200 行末)。
  2. 文件追加至 1255 行；下次 ingest 从 1200 行末起增量解析，追加 g=2 的 1201–1250 行后**崩溃**，游标未更新。
  3. 重启 rebuild：若按字面跨世代取 per-fk max lineNo = max(5000, 1250) = **5000**。
  4. 重扫（游标 g=2 offset 有效、tailHash 命中）解析 1201–1255 行，全部满足「行号 ≤ 5000」→ 全部跳过追加；其中 **1251–1255 行无账本行 → 永久漏计**（此后游标与文件均不再变化，恒跳过，数字持续偏低）。
- 修正方向（归宿主裁决，本核实者不改设计）：索引按 **(fk, 当代 g)** 取值——先取 per-fk max g（游标有效时以游标 g 为准；游标损坏/缺失场景从账本行键取 max g），再在该 g 内取 max lineNo。登记位置：design.md「入账链路·落盘顺序」与「重启恢复（rebuild）」两处。

### ③ lineNo 在世代翻新场景的语义 → PASS

- g 递增后同 lineNo 不同 g → k 不同 → 键不冲突；聚合按当代 g 过滤有设计明示：design.md 状态转移表 B5 行原文「B5（世代 g 递增全文件重解，旧世代行不入统计不双计）」——过滤义务与 k 的世代段互为支撑，逻辑自洽。
- 依赖注记：同一世代内 lineNo 稳定性（1-based 行号不漂移）依赖源文件 append-only（论据 A3，归其他簇核实；本条仅登记依赖，不重验）。

---

## 前提3：中位数不可跨桶分解合并（预聚合桶淘汰的数学根基）

- **论据**：合并集合的中位数不是各桶中位数的任何函数。
- **分类**：**事实（数学恒真）** → **PASS**。
- **证据（配对反例，严格形式）**：
  - 桶A={1,3} 中位=2，桶B={2,100} 中位=51；合并 {1,2,3,100} 中位=(2+3)/2=**2.5**。
  - 桶A'={1,3} 中位=2，桶B'={4,98} 中位=**51**——桶中位数对 (2,51) 与上组**完全相同**；合并 {1,3,4,98} 中位=(3+4)/2=**3.5**。
  - 同一输入 (2,51) 映射出 2.5 与 3.5 两个不同输出 → 不存在函数 f 使 median(合并)=f(各桶中位数)。反例用偶数长桶；奇数长桶同理可构造（如 {1,3,5}∪{2,100,101}）。故对任意分桶恒真，与桶数无关（归纳可推广）。
- **min/max 可分解核对**：min(合并)=min(各桶 min)、max(合并)=max(各桶 max)——design.md 方案对比②「min/max 虽可合并但 median/p95 不行」表述正确。
- **design.md 方案对比②论证漏洞核对（上游指令专项）**：
  - 核心论断（中位数/分位数不可跨桶分解合并）数学成立，**无前提性漏洞**；由它推出「要精确分位必须存值数组」的推理有效。
  - 措辞精度注记（非漏洞、不改变决策）：「要精确分位只有两条路：存值数组或近似草图」略有过收——存在第三类「确定性分位摘要」（如 Greenwald–Khanna ε-摘要：可合并、秩误差 ≤ε 有保证），既非原始值数组也非 t-digest 型草图。但 GK 摘要仍属近似秩、不保留原始数据，违反 R4「尽量保留原始数据」，故不改变案甲决策；若未来 R4 松动可作第三选项登记。

---

## 前提4：nearest-rank 分位数口径定义唯一无歧义

- **论据**：nearest-rank 定义唯一；仓内已有同口径实现先例。
- **分类**：定义核对 + 源码先例 → **PASS**（附 1 条口径并存注记，见发现汇总 #2）。

**定义（1-based）**：n 个值升序排列，p∈(0,100] 时 rank = ⌈p/100×n⌉ ∈ [1,n]，取第 rank 小值；不插值。边界：p=100 → rank=n（=max）；p=0 → rank=0 无定义（需约定，实现通常夹到 1=min）；n=0 → 无定义（设计明示 null，不产假 0）。设计指标集只声明 p50/p95（p>0）且 n=0→null 已显式 → **设计使用域内无歧义，成立**。

**仓内同口径先例**（口径一致）：

`packages/runtime/src/services/session/gen-stats-store.ts:204-208`（实现原文）：

```ts
export function percentileNearestRank(sorted: readonly number[], p: number): number {
  const rank = Math.ceil((p / PERCENTILE_SCALE) * sorted.length)
  const index = Math.max(0, Math.min(sorted.length - 1, rank - RANK_TO_INDEX_OFFSET))
  return sorted[index]!
}
```

配套常量与注释：`:93` `const PERCENTILE_SCALE = 100`、`:99` `const RANK_TO_INDEX_OFFSET = 1`；`:199-201` 注释「最近秩百分位（nearest-rank，**不插值**）：升序切片取下标 ceil(p/100 × n) - 1」→ 与设计口径**逐字一致**（同公式、同 1-based、无插值）。shared 侧口径注释同源：`packages/shared/src/gen-stats.ts:25-26`。

**口径并存注记**：同文件 `summarizeDistribution`（`gen-stats-store.ts:216-222` 注释明示）的 p50 走「**偶数双中位均值**（与历史 aggregateTtft 口径一致，便于与旧值对照），p99 走最近秩」——即仓内既有统计页 p50 与设计声明的 nearest-rank p50 在偶数 n 时数值可不同（双中位均值 vs 下中位）。新分析页统一走 `percentileNearestRank` 则与设计口径一致，但存在跨页面同指标不同口径的呈现差异风险；设计已显式声明口径，无设计内部矛盾。

---

## 前提5：cursors.json tmp+rename 原子写在本仓有既有先例

- **论据**：remote-config 域缓存已有同模式实现。
- **分类**：源码先例 → **PASS（先例锚定，非推断）**。
- **证据**（`packages/runtime/src/services/remote-config/remote-config-fetch.ts:147-154` persistCache 原文；`:14` `import { mkdir, rename, writeFile } from 'node:fs/promises'`；`:9` 头注释「tmp+rename 原子落盘」）：

```ts
/** 写域缓存（tmp + rename 原子替换；目录不存在则创建）。 */
async function persistCache(domain: RemoteConfigDomain, envelope: RemoteCacheEnvelope): Promise<void> {
  const path = remoteCachePath(domain)
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  await writeFile(tmp, JSON.stringify(envelope, null, JSON_INDENT), 'utf-8')
  await rename(tmp, path)
  cacheSnapshots.set(domain, { mtime: mtimeOf(path), envelope })
}
```

- 设计出处核对：design.md 文件布局表 cursors.json 行「tmp + rename 原子写」；援引的 AGENTS.md remote-config 节「tmp+rename 落盘缓存」与上述实装一致。

---

## 发现汇总（供宿主裁决；本核实者不改设计）

| # | 级别 | 位置 | 内容 |
|---|------|------|------|
| 1 | **WARN** | design.md「入账链路·落盘顺序」+「重启恢复（rebuild）」 | 「per-fk 最大 lineNo 索引」未写明世代 scoping；跨世代字面读法在「B5 重写 + 当代崩溃窗」组合下产生永久漏计（场景见前提2②）。修正方向：索引按 (fk, 当代 g) 取值。前提本身（k 含行号、可反推）仍成立，故前提2 判 PASS 不判 FAIL |
| 2 | 注记 | gen-stats-store.ts summarizeDistribution | 仓内既有统计页 p50 = 偶数双中位均值口径，与设计声明的 nearest-rank p50 并存两口径；无设计矛盾，跨页面呈现差异风险归宿主知悉 |
| 3 | 措辞注记 | design.md 方案对比②案甲行 | 「只有两条路」存在第三类确定性分位摘要（GK ε-摘要），仍违 R4、不改变案甲决策 |

---

## 未核实风险

- **A3（源文件 append-only）**：lineNo 世代内稳定性与「行号 ≤ 阈值跳过」正确性的共同根基，归其他簇核实；本记录仅登记依赖。
- **「size 不变 mtime 变」实际频率**：A10 称罕见，本记录未做频率实测，仅核对了行为处置齐备；纯 touch 会以新世代整文件重复入账本（体积代价非正确性问题），频率高于预期时加速账本膨胀，归 B9 字节断言观察面。
- **「世代翻新 + 崩溃」复合场景 fixture 未登记**：发现 #1 是该组合的触发面；设计 B2 只登记覆盖「size 不变 mtime 变」，建议宿主裁决发现 #1 修复方向时同步补该组合 fixture 登记。
- **GK 等确定性分位摘要类**：仅登记存在性，未深入调研（超出本前提核实范围）。
