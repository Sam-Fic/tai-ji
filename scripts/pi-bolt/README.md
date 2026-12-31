# Pi-Bolt AOT 构建工具箱

用 Pi-Bolt toolchain 把**官方上游 Pi** 编成单文件 AOT 可执行文件：

- `base` —— 裸引擎（不含 taiji 扩展）
- `bundle` —— 扩展级 AOT（taiji staged 扩展逐个编译进镜像，每个扩展独立 `import()`，非 uber 单入口）

本仓不含 Pi / Pi-Bolt 源码：所有源码按需 shallow clone 进 work 缓存目录，在缓存内构建；生产文件零改动。

```bash
# 裸引擎
node scripts/pi-bolt/build.mjs base --out /tmp/pi-bolt-out-base

# 带 taiji staged 扩展
node scripts/pi-bolt/build.mjs bundle --out /tmp/pi-bolt-out-bundle
```

## 选项

| 选项 | 说明 | 缺省 |
|------|------|------|
| `--extensions <dir>` | bundle：staged 扩展根目录（`pi-*` 目录 + `_shared` 扁平布局） | `apps/electron/resources/extensions/@zhushanwen` |
| `--pi-version <x.y.z>` | 官方 Pi 版本 | `packages/shared/src/pi-distribution.ts` 的 `PI_VERSION`（import 失败回退正则 / 根 package.json 依赖） |
| `--work <dir>` | 缓存目录（源码 / runtime / manifest / 日志） | `.run/pi-bolt` |
| `--platform <p>` | `darwin-arm64` / `linux-x64` / `linux-arm64` / `win32-x64` | 宿主平台；**非宿主平台直接报错** |
| `--pi-bolt-src <dir>` | 复用已有 Pi-Bolt 源码树（须为 `pi-bolt-v1.7.4`；未打补丁会补上） | 无：clone 到 work |
| `--pi-source <dir>` | 复用已构建的官方 Pi 树（跳过 clone + npm install/build） | 无：clone + 构建到 work |
| `--runtime <path>` | 复用已有 Pi-Bolt runtime bun | 无：`fetch-runtime.sh` 下载到 work |

## 环境要求

- Node ≥ 20（`--pi-version` 缺省解析优先走 TS import，需 Node ≥ 22.6/23.6，旧版自动回退正则，不影响使用）
- bash ≥ 4.4（macOS 自带 `/bin/bash` 是 3.2；`brew install bash` 后脚本自动取 `/opt/homebrew/bin/bash`）
- git、npm（官方 Pi 树构建）、curl（runtime 下载）
- python3、rsync（Pi-Bolt `build-pi.sh` 自身依赖）
- Windows 宿主不支持（补丁只适配 `build-pi.sh`；PowerShell 路径未验证，脚本直接报错）

## 网络

- Pi-Bolt 源码 clone：GitHub `opensec-git/Pi-Bolt` tag `pi-bolt-v1.7.4`（env `PIBOLT_REPO` 可换镜像地址）
- 官方 Pi 源码 clone：GitHub `earendil-works/pi` tag `v<版本>`（env `PI_SOURCE_MIRROR` / `PI_REPO` 可换镜像地址）
- 官方 Pi 树 `npm ci` 需 registry；`npm run build` 会拉 models.dev 模型目录（`packages/ai` 的 `generate-models --strict`）。代理环境注意：Node 的 fetch 不认 `http_proxy`，需 `NODE_USE_ENV_PROXY=1`（Node ≥ 24）+ 代理 env
- runtime 下载：`fetch-runtime.sh`，固定与源码同版本 release（带签名校验，需 OpenSSL 3 或 Bun）

## 缓存与幂等

- work 缓存目录按内容复用：Pi-Bolt 源码打补丁幂等（`git apply --reverse --check` 判定已应用则跳过）；官方 Pi 树已构建则跳过 install/build；runtime 已在则跳过下载
- 缓存内源码树版本与 pin 不符、或树脏且补丁不完整时报错并提示删除重拉，不做静默覆盖
- 三个 `--pi-bolt-src` / `--pi-source` / `--runtime` 覆盖参数用于离线 / CI 缓存复用（如指向已验证过的构建树）

## 产物

`<out>/`：`pi` 可执行文件 + 随附资产（`theme/`、`docs/`、`native/`、`pi-bolt.txt` 等）+ `build-info.json`（piVersion / piBoltVersion / mode / platform / plugins / 补丁标识 / repoCommit；不含绝对路径、不含时间戳，保持可复现口径）。

bundle 模式运行期装配约定（taiji runtime 已接线）：

- 同目录必须带 `build-info.json`（`mode: "bundle"` + `plugins: string[]`）——runtime 据此判定 bundled 二进制，并把 staged 扩展路径改写为 `--extension builtin:<pkg>`（逐个扩展，非 uber）。
- runtime 注入 `TAIJI_EXTENSIONS_ROOT`（staged 扩展 scope 根：打包态 `Resources/extensions/@zhushanwen`，dev 态 `apps/electron/resources/extensions/@zhushanwen`）；六个扩展（permission/plan/base-tool-enhance/provider-aggregation/subagent-workflow/session-reader）已优先从该根解析 wasm/templates/bin/CLI/workflows/发行形态。staged 扩展树须随应用分发（electron-builder extraResources 已有）。
- 编译后的 builtin 扩展不自动挂载包内 `pi.skills`；runtime 会为被编译且启用的扩展追加显式 `--skill <pkg>/skills`。

打包平台 tarball（供给 `@zhushanwen/pi-binary-<platform>-<arch>`，版本号显式传参）：

```bash
node scripts/pi-bolt/package.mjs --out .run/pi-bolt/bundle --platform darwin-arm64 --version 0.13.21 --dest .run/pi-bolt/release
```

- **Pi 基座**（`pi-bolt-v<PI_VERSION>` GitHub Release）：仅 `PI_VERSION` 升级时由 `.github/workflows/pi-bolt-base.yml` 构建；其他 release 复用（base 构建输入包 `pi-bolt-work-<platform>-<piVersion>.tar.gz` 含已构建 Pi 树 + runtime）。
- **扩展级 bundled**：每次 Taiji release 由 `.github/workflows/pi-bolt-bundled.yml` 用 base 输入 + 当前 staged 扩展重建 4 平台（其中 win32-x64 目前临时走官方 fallback，待 PowerShell Pi-Bolt 构建路径验证）+ 官方 fallback 平台，平台包版本 = Taiji app 版本。

## 补丁

`patches/pi-bolt-1.7.4-official.patch`：Pi-Bolt v1.7.4 构建官方 Pi（本工具箱 pin 版本）所需的最小脚本补丁，只改 Pi-Bolt 自己的 `scripts/build-pi.sh` 与 `scripts/lib/common.sh`，不含任何 Pi 源码。内容：

1. `pi_entries` 对 `src/core/tools/search-worker.ts` 的存在性守卫（官方树无此文件，不守卫直接 `TS100160` 构建失败）
2. `--version` 自检的版本行包装入口（`.pibolt-version-entry.ts`）+ `stage_plugins` 生成入口对 `version-fast-path.ts` 的导入守卫（官方树无 fork 专属 `src/pi-bolt.ts`，守卫条件为「无 version-fast-path.ts 或无 pi-bolt.ts」）
3. `pi-ai-extension-view` 子路径解析插件（把该 import 钉到 Pi src 文件——官方树 exports 声明后 dist 产物在运行期缺模块，映射到 src 即修复）
4. JSON→虚拟 TS 构建插件与 Bun.build 失败 `try/catch`（对当前官方版本非必需，保留作兼容）

该补丁已经过「官方 Pi + taiji 23 个 staged 扩展」全量构建与 RPC 级验证（faux provider 零 token 驱动：get_state / get_commands / 真实 todo 工具 / 23 扩展逐个启动零 extension_error）。
