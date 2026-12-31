# cache-probe（scripts/perf-probes/cache-probe，非扩展包）

前缀稳定性长期数据采集 extension。零行为影响：只在 system prompt / tools 指纹变化时向 session JSONL 写 `cache-probe` custom entry（不进 LLM 上下文），配合 `analyze.py` 把 turn 首笔 cache miss 归因为「前缀变化（可修）」vs「服务端淘汰（不可修）」。

## 组成

- `src/index.ts` — 探针工厂（9 个指纹 hash：7 个输入侧来自 `systemPromptOptions` + `getAllTools()`，`spFull`/`toolsSent` 来自 `before_provider_request` 的最终 payload）
- `src/fingerprint.ts` — 指纹纯函数层（stable stringify / hash / entry 构建）
- `analyze.py` — 归因分析脚本（只读，扫一个或多个 session 目录）

## entry schema v2（数据量精简，长期采集友好）

- hash 为 sha256 前 16 hex；**baseline entry** 存全量 9 hash + cwd + startReason（实测单行约 550B，随 cwd 长度浮动）；**normal entry** 只存变化项增量（单部位变化实测单行约 200B）；无变化 turn 零写入
- `seq` = 进程内 before_agent_start 触发计数，随 entry 落盘供人工排序诊断；当前无自动消费方（analyze.py 不读 seq）

## 挂载方式（长期采集）

dev-link 本地源码（live edit，推荐日常使用）：

```bash
# 见 .agents/skills/dev-link/；或直接用 pi 指定入口
pi --extension <repo>/scripts/perf-probes/cache-probe/index.ts "<prompt>"
pi --continue --extension <repo>/scripts/perf-probes/cache-probe/index.ts "<prompt>"
```

探针经 `--extension` 加载位于 extension 链头（pi 固定顺序），但 spFull/toolsSent 从 `before_provider_request` 的最终请求体提取，是 LLM 实际收到的前缀，不受链位置影响。

## 归因分析

```bash
# pi CLI 会话 + taiji runtime 会话（<dataDir>/agent/sessions，getSessionsDir 口径）
python3 scripts/perf-probes/cache-probe/analyze.py ~/.pi/agent/sessions ~/.taiji/agent/sessions
# 可选 --since YYYY-MM-DD：只分析 mtime 在该日期之后的 session
```

输出五部分：扫描概览 / 命中率基线 / 归因矩阵 / 进程边界漂移 / GO-NO-GO 决策建议。

归因解读：第 3 部分只统计间隔 <30min、模型未切换、探针覆盖的 turn 首笔 miss，按前缀是否变化分档——「前缀变化（可修）」档指向可固化的前缀漂移；「前缀未变仍 miss」档指向服务端淘汰 / 链盲区（不可修）。第 5 部分：归因矩阵有效 turn 满 200 后，按「前缀变化贡献的 miss token 占比」给倾向——占比 ≥50% → GO，≤30% → NO-GO，之间为混合成因需人工决策。

## 已知限制（实测查明）

- Google 系模型的 system prompt 不可观测：pi-ai 对 Google 请求的 `systemInstruction` 恒传 string（`google-generative-ai.js` / `google-vertex.js` 实装），`extractSystem` 不消费 string 形态 → Google 流量的 `spFull` 恒为哨兵值 `no-system`，system prompt 漂移会被归因矩阵计入「前缀未变」档。仅当采集范围纳入 Google 系模型时构成实际失明（当前采集 fleet 无 Google 模型，零影响）。
- pi CLI 启动路径（`--session` / `--continue` / `--resume`）的 session_start reason 恒为 `startup`（pi 侧只做 SessionManager.open/continueRecent，不走运行时 switch 路径；`resume` / `new` / `fork` 仅运行时 switch/fork 出现，`reload` 仅 /reload 出现）——跨进程识别靠 baseline 标记 + 时间戳 gap，漂移检测靠 hash 对比，均不受影响。
- 同进程内修改 AGENTS.md 不进 system prompt（pi 启动快照），contextFiles 漂移只出现在跨进程边界——pi 的行为，不是探针缺陷。
- 真实环境实测发现：extension 链（如 subagent-workflow）存在每 turn 级的 system prompt 动态注入，由 spFull 单独捕获——这正是它存在的价值。

## 日常维护

- 校验：`pnpm exec vitest run scripts/__tests__/cache-probe.test.mjs`（探针移出 `extensions/` 后不再进 `extensions:test` 包组；CI 挂 `scripts-guards` 显式清单）
- 每日检查：跑一次 analyze.py，确认 `sessions_with_probe` 增长、`error entries` 为 0 或已知原因
- 归因矩阵内有效 turn（analyze.py 第 3 部分 core 过滤：排除间隔>30min、模型切换、探针未覆盖的 turn）满 200 后，analyze.py 第 5 部分给出快照方案 GO/NO-GO 倾向
