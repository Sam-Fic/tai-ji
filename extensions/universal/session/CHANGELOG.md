# @zhushanwen/pi-session-reader

## 0.18.2

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 0.18.1

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 0.18.0

### Minor Changes

- a4ddf23092: workflow 读面切换 workflow-next：发现链改为 runs 目录运行日志直扫（`<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/`），tool-handler 与 discovery 对齐新契约；旧 workflow2 注册条目读面退役（workflow2 引擎会话的 runs 目录不再被误读）。

## 0.17.0

### Minor Changes

- a5be546086: workflow 运行日志术语统一：parseWorkflow2RunLogStream、isWorkflow2RunLogPath 等导出改名，并新增旧 manifest 键（rootSessionId、parentRecordId）自动兼容读。

## 0.16.3

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.16.2

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.16.1

### Patch Changes

- d4d02f9b5: chore: refresh dependency range (triggered by @zhushanwen/subagent-core@4.0.0 → @zhushanwen/subagent-core@4.0.1)

## 0.16.0

### Minor Changes

- 31bf5fee3: Workflow redesign wave: subagent group identity, member projection, and cross-package rename sweep.

  - Subagent groups (M1-M4): `groupId` identity plumbing with a machine-checked registry, group projection with file delivery and bounded notify, retirement of the `subagent_batch` tool and its builtin script (breaking for workflows that call it — use session-manager dispatch instead), and hot-reloadable `maxConcurrent` at acquire time.
  - Cross-package rename sweep (B1-B5): renamed types, wire/persisted identifiers, private methods, and generic word fields with dual-read on the wire; one-shot fork session notice via `before_agent_start` (U1); loud `record-created` journal write failure (U5).
  - Workflow scripts move to the workflow2 static contract: single command registration, canvas topology from branch declarations, call-site skeleton parsing in `extension-protocol` (replacing the retired dialect analyzer family). Session-reader follows the new workflow/subagent journal layout.

- 31bf5fee3: workflow 读侧改 journal 直读：workflow 运行记录不再经旧 run-events/record 文件族解析，改读 workflow2 journal JSONL（seq 链校验，损坏 fail-visible），运行折叠 / 事件投影 / token 统计随新事件模型对齐。

## 0.15.6

### Patch Changes

- ff2ac33ae: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.35.0 → @zhushanwen/extension-protocol@0.36.0)

## 0.15.5

### Patch Changes

- 32780386e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.34.0 → @zhushanwen/extension-protocol@0.35.0)

## 0.15.4

### Patch Changes

- 68771ad47: Align session_read tool parameter types with the pi-schema contract (schema-derived Static instead of a hand-written interface; runtime narrowing unchanged).

## 0.15.3

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 0.15.2

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0)

## 0.15.1

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 0.15.0

### Minor Changes

- ada38ebfc: 标题元数据缓存退役 TTL 失效通道，仅按目录 mtime 变化失效：目录 mtime 不变期间不再定时重扫；`METADATA_CACHE_TTL_MS` 导出移除。

## 0.14.1

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 0.14.0

### Minor Changes

- d2b945a20: 锚扫描适配会话解析 fail-fast 契约：含非法 message role 的会话文件在锚查找与归因扫描中整体跳过（不再按行局部解析出部分结果），新增导出 `readParsedEntriesBestEffort` 供候选容错读复用；显式报错的主读链行为不变。

## 0.13.3

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.25.0 → @zhushanwen/extension-protocol@0.26.0)

## 0.13.2

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0)

## 0.13.1

### Patch Changes

- da658a786: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.23.0 → @zhushanwen/extension-protocol@0.24.0)

## 0.13.0

### Minor Changes

- df839883b: session_read now recognizes archived sessions: referencing an archived session by name or id fragment returns a summary-only view marked as archived (built from its plain-text ledger without decompression) instead of "no match", with archive hints added to find/doctor output; environments without an archive directory behave exactly as before.

## 0.12.0

### Minor Changes

- 58a70ebc9: Session and subagent discovery now reads from the new `ext-sessions` store tree (per-root-session partitions with `records/` and `sessions/` subdirectories) instead of the flat `<agentDir>/subagents/` layout, and exact session-id queries are matched first before fuzzy search.

## 0.11.0

### Minor Changes

- 796f01b29: session_read 各 action 结果 details 新增 summary 收起态一行摘要（按 action 分派推导），并新增 TUI 折叠态渲染。

## 0.10.4

### Patch Changes

- 7babdefa7: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.4 → @zhushanwen/pi-ext-guards@0.5.0)

## 0.10.3

### Patch Changes

- 993ee907f: Slim the session_read declaration — action semantics collapse into the action enum description, parameter prose shrinks to essentials, guidelines keep only reading discipline — and mark it exposure:deferred, so the tool activates on a tool_search hit instead of the resident tool list.

  Standalone pi users: deferred tools activate via pi's built-in tool_search, which ships inactive — add `"+tool_search"` to `defaultTools` in `<agentDir>/settings.json` (the `+` prefix keeps the read/bash/edit/write defaults) before the tool is reachable; without it the tool stays invisible to the model.

## 0.10.2

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/pi-ext-guards@0.4.3 → @zhushanwen/pi-ext-guards@0.4.4)

## 0.10.1

### Patch Changes

- 32854b942: chore: refresh dependency range (triggered by @zhushanwen/zcode-session-source@0.2.5 → @zhushanwen/zcode-session-source@0.2.6)

## 0.10.0

### Minor Changes

- 802af968f: The session outline now folds record-only entries (usage, session info, model changes, custom audit entries, branch summaries): outline lines and turn counts reflect conversation turns only, while expand/detail still reach every entry by its original turn index (requires pi 1.0.0).

## 0.9.1

### Patch Changes

- 492e02447: chore: refresh dependency range (triggered by @zhushanwen/zcode-session-source@0.2.3 → @zhushanwen/zcode-session-source@0.2.4)

## 0.9.0

### Minor Changes

- 0d36077d4: workflow run 发现链收敛为单档：只识别 workflow-record v2 注册条目（recordPath 锚点指向 record 流），v1 全量快照条目与旧 workflow-state-link 指针条目不再被识别——历史格式 run 从读侧静默消失（不拒读、不报错；ADR-0095 裁决：项目未上线无历史数据，不迁移不兼容）。zcode 锚同步只认 v2 终态条，v1 快照形态不再命中。

## 0.8.1

### Patch Changes

- 8aa4b40e8: chore: refresh dependency range (triggered by @zhushanwen/zcode-session-source@0.2.1 → @zhushanwen/zcode-session-source@0.2.2)

## 0.8.0

### Minor Changes

- 50f31a73c: Teach session_read to discover and overview workflow runs recorded in the new v2 record-stream format: workflow refs now resolve through a three-tier entry chain (v2 workflow-record journal anchor > v1 snapshot > legacy workflow-state-link pointer), `.record.jsonl` streams are parsed directly into run overviews with three-state status (running | interrupted | done), and zcode session anchors additionally accept v2 settled subagent-record entries while keeping v1 snapshot reads compatible.

## 0.7.0

### Minor Changes

- 43a50ae2e: `session_read` can now route into zcode engine sessions: resolves zcode session ids and record anchors (with an explicit db-path allowlist gate and a readable error surface for unsupported hosts or schema drift), reads zcode manifests directly, and includes zcode subagent nodes in family queries. Parse/header first-line primitives now come from `@zhushanwen/session-core`, keeping byte-level behavior identical.

## 0.6.1

### Patch Changes

- a59739edb: refactor(extensions): single-source rename landing pipeline and session-reader units
