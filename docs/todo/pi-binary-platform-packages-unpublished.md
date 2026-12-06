# Build 门阻塞：pi-binary 平台包未发布（已解除）

**状态**：已解除（2026-12-06，pi-dist-publish 工作流完成六平台 1.8.0 发布；npmjs 上各平台包 versions 为 `0.0.0-stage`、`1.8.0`，Build 锚定解析可命中，重跑 Build 即绿）。

## 症状

dev-0.13.9 线 PR CI（run 47598715793）三平台 Build job 全红，同一失败点：

```
Error: pi-registry-unavailable:darwin-arm64:404
  at scripts/pi-dist/registry-anchor.mjs:12
```

"Resolve pi platform anchors" 步骤按 `PI_PLATFORM_MATRIX` 逐平台查 npmmirror 的 `@zhushanwen/pi-binary-<platform>-<arch>@<PI_VERSION>`（build.yml 钉 1.8.0，与根 package.json 的 pi-coding-agent 1.8.0 一致，C-build-07 S1 门通过），首个 key 即 404。

## 根因

平台包**任何版本都未发布过**（npmjs 与 npmmirror 两个 registry 的 `@zhushanwen/pi-binary-darwin-arm64` versions 均为空）。这是 pi 独立分发特性（3bcced418）的发布前置：Build 期锚定（manifest `piVersion`/`piAssets`，B-PD6）与用户机器首启 runtime-cache 下载链（`ensurePiRuntime` → `piPackageName`）都依赖这批包在 registry 存在。包本体经 `pi-dist-publish.yml`（workflow_dispatch，verify 上游 SHA256SUMS 后 publish，NPM_TOKEN 走 secrets）发布——发布是发布操作，不在 PR 修复会话授权范围内。

## 解除条件

用户裁决后触发 `pi-dist-publish` workflow（version=1.8.0，六平台一次发布）；发布完成重跑 Build 即绿。注意 pi-dist.mjs verify 依赖上游 `https://github.com/earendil-works/pi/releases/download/v1.8.0/SHA256SUMS` 可达，发布窗先看该步。
