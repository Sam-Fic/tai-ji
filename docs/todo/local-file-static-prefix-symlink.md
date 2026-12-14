# local-file 静态前缀域缺 realpath 复核（待裁决，纵深加固）

状态：未修复，待裁决——既有白名单设计的纵深缺口（非本次改动引入）；触发前提 = 白名单目录内已存在指向外部的符号链接，而能写该目录的主体本身已具备同权限读写能力，因此不是提权通道，属「读取面/打开面与白名单意图不一致」。修复需先裁决静态前缀域是否统一按真实路径复核，以及 macOS 父目录符号链接（`/var` → `/private/var`）的双通道判定。

## 现状

`apps/electron/main/utils/local-file-prefixes.ts`：

- 会话项目 `.tmp/` 域在词法命中后有 realpath 复核（`isPathUnderSessionTmp`，S-6：防 `.tmp/` 下符号链接指向白名单外）。
- 静态前缀域（`computeLocalFilePrefixes` 产物：`<dataDir>` / dev 项目根 / cwd / tmpdir / Documents|Desktop|Downloads）只做词法 `isPathInAllowedPrefixes` + `statSync`（跟随符号链接）。

同一谓词被三个入口复用，缺口对三面一致：

1. `localFile:servable` / `localFile:read`（预检/源码读取）：按链接路径判定通过，读取的是链接目标内容；
2. `localFile:open-in-browser`：把链接路径交 `shell.openPath`（`.html` / `.htm` 闸只约束链接名）；
3. `protocol.handle('local-file')`：按链接路径判定后 `net.fetch` 跟随链接（图片/iframe 服务）。

## 候选方向（需裁决，勿直接改）

1. 静态前缀域也做 realpath 复核（与 `.tmp` 域对齐）：真实路径必须仍落在同一前缀集内。代价：前缀集需同时承认真实路径形态，否则 macOS `/var` 符号链接会让合法路径被拒——需先定义「词法命中 ∪ 真实路径命中」的判定语义。
2. 只在打开/读取通道做复核（协议 handler 图片面不动）：缩小影响面，但三入口判定分叉。
3. 保持现状 + 本登记（当前选择）：威胁模型上不构成提权，仅一致性/纵深缺口。

## 判定方式

在白名单目录（如会话 `artifacts/`）内建一个指向白名单外的 `.html` 符号链接，分别走三条通道观察：预检/读取是否成功、`open-in-browser` 是否打开、iframe 是否加载。

关联：`docs/architecture/data-source-registry.md` #51；ADR-0118（读/预检通道收窄 + `.tmp` realpath 复核）。
