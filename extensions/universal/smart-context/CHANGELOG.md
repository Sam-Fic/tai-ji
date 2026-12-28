# @zhushanwen/pi-smart-context

## 0.6.10

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 0.6.9

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 0.6.8

### Patch Changes

- a4ddf23092: 后台压缩落盘前按当前活跃路径校验触发快照末端：生成期间会话回退或切换分支、快照末端已离开活跃路径时放弃落盘（dropped reason `branch-diverged`），并在通知文案中如实说明当前分支上下文未受影响。

## 0.6.7

### Patch Changes

- a5be546086: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@1.0.2 → @zhushanwen/extension-protocol@2.0.0)

## 0.6.6

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.6.5

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.6.4

### Patch Changes

- 31bf5fee3: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.36.0 → @zhushanwen/extension-protocol@1.0.0, @zhushanwen/pi-ext-guards@0.5.1 → @zhushanwen/pi-ext-guards@0.6.0, @zhushanwen/pi-llm-shared@0.13.2 → @zhushanwen/pi-llm-shared@1.0.0)

## 0.6.3

### Patch Changes

- ff2ac33ae: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.35.0 → @zhushanwen/extension-protocol@0.36.0)

## 0.6.2

### Patch Changes

- 32780386e: fix(context-usage): composer 上下文环压缩后改为呈现重估用量而非 0%——compact 后 usage 未落盘窗口内返回按压缩前后 token 差估算的即时值，消除压缩后短暂显示空环的误导

## 0.6.1

### Patch Changes

- 68771ad47: (no changeset body; patch version bump)

## 0.6.0

### Minor Changes

- df5ae796f: 系统消息通知通道三分（此前四类全走 nextTurn 队列 + display:true，导致用户在压缩完成后才收到「到阈值了」的过期判断）：

  - 阈值提醒 / 压缩失败 / 手动压缩回执改走 user 通道（无 deliverAs + triggerTurn:false，空闲时同帧 append，对话流立刻可见；streaming 窗口内挂回合尾）
  - agent 通道常驻内容（三条件自查 / 模型跨界 / downshift）改在 `before_agent_start` 投递那一刻用实时事实复核——用量未知、已压缩、不再越档的条目直接丢弃，不再把压缩前的「已越阈值」原样投出
  - 压缩完成回执保留 nextTurn（一次性事实，不随后续状态失真）
  - 档位序号按用户配置表的绝对位置计算（此前用本次越过列表的下标，单独越过 600K 会输出「第 1 档」）；序号经 `crossedTierOrdinals` 随用户行载荷下发，ui 不再自行推断

## 0.5.6

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 0.5.5

### Patch Changes

- 2cffda2dc: 压缩/标题/分类器的 LLM 调用改经 `ctx.modelRegistry.streamSimple`（虚拟模型感知通路），不再直连 `pi-ai/compat`

  会话模型是 provider-aggregation 的模型路由（`api === "pi-virtual"`）时，原先的 `completeSimple` 直连会恒抛 `No API provider registered for api: pi-virtual`：后台压缩连续失败三次熔断、标题生成与权限分类器静默降级。两条通道对虚拟模型的感知能力不对称（compat 是静态 api 目录分发层；`ModelRegistry.streamSimple` 内部先 route 到物理端点再转发），现已统一走 registry 门面，cross-mode 的 `compact()` 也显式传入该 streamFn。附带修复：失败诊断取 `errorMessage`（`lazyStream` setup 失败的唯一载荷），不再只剩「摘要生成未返回结果」。

## 0.5.4

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0)

## 0.5.3

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 0.5.2

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.28.0 → @zhushanwen/extension-protocol@0.29.0, @zhushanwen/pi-extension-logger@0.6.2 → @zhushanwen/pi-extension-logger@0.7.0, @zhushanwen/pi-llm-shared@0.12.1 → @zhushanwen/pi-llm-shared@0.13.0)

## 0.5.1

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 0.5.0

### Minor Changes

- d2b945a20: 上下文压缩后台化：compact_context 工具触发立即返回成功回执，压缩生成期间对话不被拒绝、不被掐断（后台执行，完成后下一次请求自动切换到压缩后上下文）；新增 autoCompactThresholdRatio 配置（默认 0.9，相对模型窗口的自动触发线，smart-context-ext-config.json 可改）；落盘形态与原生压缩完全一致（可重载、可 fork）；完成/失败经通知通道播报。/compact 手动命令与溢出恢复压缩保持同步行为（设计例外，ADR-0182）。

- d2b945a20: compact_context 工具 details 删除 launched / fellBack 两个字段（压缩结果以注入消息与 summary 字段为准）；窗口告警的压缩触发线改读 pi 包导出的 `DEFAULT_COMPACTION_SETTINGS.reserveTokens`（当前值不变，pi 升级调整默认值时自动跟随）。

## 0.4.4

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 0.4.3

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0)

## 0.4.2

### Patch Changes

- 318994f4a: The `compact_context` tool is now always declared to the model (resident) instead of being activated only through tool_search.

## 0.4.1

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0, @zhushanwen/pi-llm-shared@0.11.3 → @zhushanwen/pi-llm-shared@0.12.0)

## 0.4.0

### Minor Changes

- 796f01b29: compact_context 结果 details 新增 summary 收起态一行摘要，并新增 TUI 折叠态渲染。

## 0.3.9

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0, @zhushanwen/pi-llm-shared@0.11.2 → @zhushanwen/pi-llm-shared@0.11.3)

## 0.3.8

### Patch Changes

- 993ee907f: Mark compact_context exposure:deferred (it activates on a tool_search hit instead of the resident tool list) and trim its description — the three-condition self-check remains the single source of calling discipline.

  Standalone pi users: deferred tools activate via pi's built-in tool_search, which ships inactive — add `"+tool_search"` to `defaultTools` in `<agentDir>/settings.json` (the `+` prefix keeps the read/bash/edit/write defaults) before the tool is reachable; without it the tool stays invisible to the model.

## 0.3.7

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.3 → @zhushanwen/pi-ext-guards@0.4.4, @zhushanwen/pi-llm-shared@0.11.1 → @zhushanwen/pi-llm-shared@0.11.2)

## 0.3.6

### Patch Changes

- 802af968f: Pin the pi peer dependency range to ^1.0.0 (smart-context also pins typebox; stale pi implementation anchors in comments refreshed to 1.0.0). No behavior change.

## 0.3.5

### Patch Changes

- 0d36077d4: All smart-context notifications — compact results (success and failure), threshold reminder, and the two model_select notices (boundary crossing and downshift suggestion) — now flow through a single `sendSmartContextNotice` exit on the `nextTurn` delivery lane: they ride in with the next user prompt as custom-role context instead of starting their own run. This removes the race where a notification run contended with the user's next message and got it rejected with "Agent is already processing" — most notably right after a compaction finished. Accepted trade-off: the threshold reminder no longer takes effect while the agent sits idle; it lands with the user's next message, with pi's built-in overflow auto-compaction as the backstop. Notices stay visible in the conversation flow (`customType: smart-context`, `details.source` records the origin for troubleshooting).

## 0.3.4

### Patch Changes

- 43a50ae2e: chore: refresh dependency range (triggered by @zhushanwen/pi-llm-shared@0.9.0 → @zhushanwen/pi-llm-shared@0.10.0)

## 0.3.3

### Patch Changes

- 8285841af: Fired reminder tiers are now restored from session entries on startup, so compact-context reminders survive a session reload instead of re-firing from scratch; reminder follow-ups are delivered quietly without stealing focus.

## 0.3.2

### Patch Changes

- a59739edb: feat(smart-context): change default reminder thresholds to 400K/500K/600K
