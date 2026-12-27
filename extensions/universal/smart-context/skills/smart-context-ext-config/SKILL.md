---
name: smart-context-ext-config
description: "配置 @zhushanwen/pi-smart-context（智能上下文压缩：agent 自决 compact_context 工具 + 模型回合边界（turn_end）后台自动压缩 + 双模式摘要生成 + 3 档阈值提醒）时加载。含配置文件路径、schema、默认值、双模式说明、排障。触发词：smart-context 配置、压缩配置、compact 配置、上下文压缩、压缩模型、提醒阈值、排除模型、自动压缩、后台压缩。"
---

# smart-context 配置指南

## 功能概览

- `compact_context` 工具：agent 在「任务阶段性完成 && 压缩不影响后续 && 上下文超阈值」时自决调用
- 后台自动压缩：每个模型回合边界（`turn_end`，含 goal 连续 followUp 自跑）若 token 用量越过 `autoCompactThresholdRatio` × 当前模型窗口即自动触发，无需 agent 调用工具。与 `compact_context` 工具共享 session 级互斥（同一时刻只有一个压缩任务在跑）；连续失败 3 次后熔断——只停自动触发，`compact_context` 工具路径不受影响
- 双模式摘要生成：压缩模型 = 当前模型 → same-model 模式（KV 缓存命中，成本最低质量最高）；不同 → cross-model 模式（廉价模型 + 最小输入）
- 3 档阈值提醒：越过档位时 agent 收到一次性提示（自行判断，不强制）。投递为静默注入——只进下一轮 LLM 上下文，不触发新 turn、不进对话流；同一档位不会重复提醒（已提醒档位随 session 持久化，reload / 重启后不丢）
- 排除模型：命中列表的会话模型整体关闭本功能（回落 pi 原生压缩）
- pi 内建自动压缩的触发线保留为最后防线，其压缩执行也走本扩展逻辑

## 配置文件

路径：`<agentDir>/config/smart-context-ext-config.json`（`<agentDir>` = `getAgentDir()`，默认 `~/.pi/agent`，taiji 环境 `~/.taiji/agent`；`PI_CODING_AGENT_DIR` 可覆盖）。

### Schema

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 总开关 |
| `compactModel` | `{type:"ref", ref:string}` | `{type:"ref", ref:""}` | 压缩模型（完整 `provider/modelId`）。`ref` 为空 = 跟随当前会话模型（same-model 模式）；等于当前模型同样进 same-model 模式 |
| `reminderThresholds` | `number[]` | `[400000, 500000, 600000]` | 3 档提醒阈值（token 绝对数，升序） |
| `excludedModels` | `string[]` | `[]` | 排除模型列表，完整 `provider/modelId` 精准等值匹配（如 `"deepseek/deepseek-chat"`），不做前缀匹配 |
| `autoCompactThresholdRatio` | `number` | `0.9` | 后台自动压缩触发线：相对当前模型窗口的用量比例，`tokens ≥ ratio × 窗口` 即触发（越过含等于）。合法区间 `[0, 1]`，非有限数或越界值钳制到区间内。与 `reminderThresholds` 三档提醒是两个独立行为，各自配置 |

### 配置示例

```json
{
  "enabled": true,
  "compactModel": { "type": "ref", "ref": "xiaomi-token-plan-cn/mimo-v2.6-flash" },
  "reminderThresholds": [400000, 500000, 600000],
  "excludedModels": ["deepseek/deepseek-chat"],
  "autoCompactThresholdRatio": 0.9
}
```

## 生效时机

配置为读时热加载（mtime 检测）：修改保存后**下一次事件（压缩/提醒/工具调用）即生效**，无需重启会话。

## 模式选择建议

- 当前模型缓存便宜（如 DeepSeek）→ 加入 `excludedModels`，压缩反而更贵
- 当前模型缓存贵 + 有廉价可用模型 → `compactModel` 配廉价模型（cross-model）
- 想要最高摘要质量 + 最低成本 → `compactModel` 留空或配成当前模型（same-model，KV 缓存命中）

## 排障

- 压缩回退当前模型：`compactModel.ref` 指向的模型不可用（无凭证/已删）——换可用模型或留空
- 工具调用被拒「已禁用」/「已排除」：检查 `enabled` 与 `excludedModels`
- 提醒未出现：`getContextUsage().tokens` 在压缩后首个响应前为 null，属正常（下轮恢复）
- 连续接管失败 3 次后不再接管：本会话熔断保护，查看 `TAIJI_AGENT_DEBUG=1` 日志定位失败原因
- 后台自动压缩未触发：`getContextUsage().tokens` 在压缩后首个响应前为 null 时跳过本轮；同一 session 有压缩任务在跑时互斥等待；后台连续失败 3 次后熔断只停自动触发（`compact_context` 工具仍可用），看 `TAIJI_AGENT_DEBUG=1` 日志中 `background compaction circuit breaker open` 定位
- 调试：`TAIJI_AGENT_DEBUG=1` 后看 `[smart-context]` 前缀日志（`~/.pi/agent/logs/`）
