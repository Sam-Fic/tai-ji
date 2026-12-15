# local-file 静态前缀域 realpath 复核（已修复）

状态：已修复（2026-12-15，随 fix-chat-html-full-screen 审查修复）。原登记 = 既有白名单设计的纵深缺口：静态前缀域只做词法判定，白名单目录内指向外部的符号链接会把读取/预检/打开面带出白名单。

## 修法

`apps/electron/main/utils/local-file-prefixes.ts` 的共用谓词 `isPathInAllowedPrefixes` 增加真实路径复核（四个入口同源消费：协议 handler / servable 预检 / read / open-in-browser）：

1. 词法命中才触 fs（词法越界路径零 fs 访问，不构成任意路径的存在性探测通道）；
2. `realpath(resolved)` 必须仍落在词法前缀集内，或落在**前缀自身的真实形态**内（前缀本身是符号链接：macOS `os.tmpdir()` 的 `/var` → `/private/var`、用户内容目录挂载在别的卷）；
3. 目标不存在或不可解析（ENOENT / 权限等）回落词法判定，不比复核前更紧，存在性检查后续接住。

单测覆盖：目录内链接外逃拒绝（且不触 stat）/ 合法链接放行 / 符号链接前缀放行 / ENOENT 回落 / 词法越界不触 realpath（`apps/electron/main/test/local-file.test.ts`、`input-validators.test.ts`）。

## 同批修复的相邻问题

会话项目 `.tmp/` 准入的 realpath 复核由「用真实路径重算 encodeCwd」改为「按同一会话 cwd 的真实形态比对」，并在词法候选为空时按真实目标反推候选 cwd——符号链接父目录的 cwd（macOS `/var` → `/private/var`）不再被误拒，`.tmp` 内链接外逃仍拒绝。实测 macOS `/var` 形态下会话目录名可能按真实 cwd 编码（宿主 getcwd 解符号链接），验收剧本 `p1-render-html-preview-fullscreen` 已改用 `os.tmpdir()` 作为 cwd 作回归样本。

残留边界：路径已是真实形态且会话目录名按词法 cwd 编码的组合仍不命中（需读会话 header 反查，成本高；当前场景以词法路径引用为主）。

关联：`docs/architecture/data-source-registry.md` #51；ADR-0118（读/预检通道收窄 + `.tmp` realpath 复核）。
