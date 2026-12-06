#!/usr/bin/env bash
# TaiJi one-line installer for macOS / Linux.
# Shipped as a release attachment on both mirrors; the script itself still
# resolves and installs the latest release at run time. Invocation forms:
#   CN (GitCode; README pins the script URL to a release version):
#     curl -fsSL https://gitcode.com/qq_18433817/tai-ji/releases/download/v<X.Y.Z>/install.sh | bash
#   Global (GitHub, latest attachment):
#     curl -fsSL https://github.com/zhushanwen321/tai-ji/releases/latest/download/install.sh | bash -s -- --mirror github
# Offline tool modes (no network, no install; they run the same functions as
# the install flow):
#   bash install.sh --resolve <manifest.json> <darwin|linux> <arm64|x64>
#   bash install.sh --verify-sha256 <file> <expected-sha256>
#   bash install.sh --latest-tag <gitcode-releases-latest-api.json>
#   bash install.sh --plan <gitcode-manifest.json|down> <github-manifest.json|down> [<os> <arch>]
#       Runs the mirror selection of the install flow on local manifest files
#       ("down" = that mirror is unreachable) and prints the chosen mirror.
#   bash install.sh --largest-file <dir> [<find-name-pattern>]
#       The largest-file pipeline of the Linux icon extraction; default pattern
#       is '*.png'. Prints file=<path>, file= when nothing matches.
# Constraints: the manifest is parsed with sed/grep/awk only (no jq/python3/node on
# user machines); macOS ships bash 3.2, so no bash 4+ features are used. All output
# text is ASCII: terminals on any locale must decode it. Prompts are in English
# on purpose; comments may be Chinese (never executed).

set -eu
set -o pipefail

VERSION_ARG=""
MIRROR="auto"
NO_LAUNCH=0
TOOL_RESOLVE=0
TOOL_VERIFY=0
TOOL_LATEST_TAG=0
TOOL_PLAN=0
TOOL_LARGEST_FILE=0
# 用户已同意让正在运行的 TaiJi 退出（见 confirm_quit_if_running）。
QUIT_APPROVED=0

GITCODE_BASE="https://gitcode.com/qq_18433817/tai-ji/releases"
GITHUB_BASE="https://github.com/zhushanwen321/tai-ji/releases"
RELEASE_PAGE="https://github.com/zhushanwen321/tai-ji/releases"
# gitcode 没有 latest 附件别名（releases/latest/download 与 raw/main 都返回网页
# 而非文件），最新版号只能经 API 获取后再走版本化附件地址。
GITCODE_API_LATEST="https://gitcode.com/api/v5/repos/qq_18433817/tai-ji/releases/latest"

WORK_DIR=""
MOUNT_POINT=""
MOUNTED=0
LAUNCH_TARGET=""

MIRROR_BASE=""
RES_VERSION=""
RES_ASSET=""
RES_SHA=""
RES_SIZE=""
PLAN_GITCODE=""
PLAN_GITHUB=""
DETECTED_OS=""
DETECTED_ARCH=""

err() { printf 'ERROR: %s\n' "$*" >&2; }
info() { printf '%s\n' "$*"; }
die() {
  err "$1"
  exit "${2:-1}"
}

usage() {
  cat >&2 <<'USAGE'
TaiJi installer (macOS / Linux)

Usage:
  bash install.sh [--version X.Y.Z] [--mirror gitcode|github|auto] [--no-launch]

  When piping the script (curl ... | bash), options go after `-s --`:
    curl -fsSL <install.sh url> | bash -s -- --mirror github

Offline tool modes (no network, no install):
  bash install.sh --resolve <manifest.json> <darwin|linux> <arm64|x64>
      Prints: version=<v> asset=<file> sha256=<hex> size=<bytes>
  bash install.sh --verify-sha256 <file> <expected-sha256>
      Exit 0 when the file hash matches, 1 otherwise.
  bash install.sh --latest-tag <api-json-file>
      Prints: version=X.Y.Z parsed from a GitCode releases/latest API JSON.
  bash install.sh --plan <gitcode-manifest.json|down> <github-manifest.json|down> [<os> <arch>]
      Runs mirror selection on local manifest files ("down" = mirror unreachable).
      Prints: base=<mirror url> version=<v> asset=<file> sha256=<hex> size=<bytes>
  bash install.sh --largest-file <dir> [<find-name-pattern>]
      Largest-file pipeline of the Linux icon extraction (default '*.png').
      Prints: file=<path>, or file= when nothing matches.

Options:
  --version X.Y.Z   Install a specific version (default: latest)
  --mirror NAME     gitcode | github | auto (default: auto, tries gitcode then github)
  --no-launch       Do not start the app after installing
  -h, --help        Show this help

Environment:
  TAIJI_INSTALL_DIR  macOS only: install TaiJi.app into this directory instead of
                     /Applications (or ~/Applications when /Applications is not
                     writable).

When the TaiJi bundle being replaced is running (macOS), the installer asks for
confirmation before asking it to quit, because that interrupts the sessions
running inside it. Without a terminal to ask on, it stops without touching the
running app.
USAGE
}

# 退出时兜底清理：卸载 dmg、删临时目录（含下载残片）。
cleanup() {
  if [ "$MOUNTED" -eq 1 ] && [ -n "$MOUNT_POINT" ]; then
    hdiutil detach "$MOUNT_POINT" >/dev/null 2>&1 \
      || hdiutil detach "$MOUNT_POINT" -force >/dev/null 2>&1 \
      || true
  fi
  if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

# 按系统+架构给出发布资产文件名；不支持的组合（linux arm64 / win32 等）return 1。
asset_name_for() {
  ver="$1"
  os="$2"
  arch="$3"
  case "$os" in
    darwin)
      case "$arch" in
        arm64) printf 'TaiJi-%s-mac-arm64.dmg\n' "$ver" ;;
        x64) printf 'TaiJi-%s-mac-x64.dmg\n' "$ver" ;;
        *) return 1 ;;
      esac
      ;;
    linux)
      case "$arch" in
        x64) printf 'TaiJi-%s-x86_64.AppImage\n' "$ver" ;;
        *) return 1 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

# 清单由发布管线固定 pretty-print（每个 key 独占一行），按行解析足够。
# 只取顶层 "version"（带引号全词，piVersion/schemaVersion 等不会误命中）。
manifest_version() {
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p' "$1" \
    | head -n 1
}

# 从 GitCode releases/latest 接口 JSON 取顶层 tag_name 原始值（含前导 v，若有）。
# 只认文件序第一个「干净」键值形态："tag_name": "vX.Y.Z"。body 等字符串值里混入的
# 假 tag_name 字样，其引号在 JSON 里被转义成 \"tag_name\"，冒号前多一个反斜杠，
# 不满足本形态，天然不命中；键序上顶层 tag_name 也最先出现，双保险。
# 兼容紧凑单行与 pretty-print 两种形态（awk match 取行内第一个匹配，非贪婪）。
latest_version_from_api() {
  awk '
    match($0, /"tag_name"[ \t]*:[ \t]*"(v?[0-9]+\.[0-9]+\.[0-9]+)"/) {
      s = substr($0, RSTART, RLENGTH)
      sub(/^"tag_name"[ \t]*:[ \t]*"/, "", s)
      sub(/"$/, "", s)
      print s
      exit
    }
  ' "$1"
}

# 定位 asset 条目（"<名>": { ... }）并取其中某字段的裸值。
# awk 括号计数限定块边界，避免跨条目误取同名字段；macOS 自带 BWK awk，
# 故用两参 match + RSTART/RLENGTH，不用 gawk 的 match 第三参数。
manifest_asset_field() {
  awk -v asset="$2" -v field="$3" '
    BEGIN { inb = 0; depth = 0 }
    inb == 0 && index($0, "\"" asset "\"") > 0 { inb = 1; depth = 1; next }
    inb == 1 {
      depth += gsub(/\{/, "{")
      depth -= gsub(/\}/, "}")
      pat = "\"" field "\"[ \t]*:[ \t]*"
      if (match($0, pat)) {
        val = substr($0, RSTART + RLENGTH)
        gsub(/[" \t,\r]/, "", val)
        print val
        exit
      }
      if (depth <= 0) exit 1
    }
  ' "$1"
}

# 解析清单并选出当前平台资产 → 设置 RES_* 全局。
# 返回码：0 成功 / 2 该平台暂无安装包 / 3 清单解析失败。只打印错误，不退出，
# 让 auto 镜像回退与工具模式各自决定退出策略。
resolve_asset() {
  mf="$1"
  os="$2"
  arch="$3"
  RES_VERSION=""
  RES_ASSET=""
  RES_SHA=""
  RES_SIZE=""
  RES_VERSION="$(manifest_version "$mf")" || RES_VERSION=""
  if ! printf '%s' "$RES_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    err "Manifest parse failed: top-level 'version' missing or not X.Y.Z (got: '$RES_VERSION')."
    return 3
  fi
  if ! RES_ASSET="$(asset_name_for "$RES_VERSION" "$os" "$arch")"; then
    err "No TaiJi package for this platform yet: os=$os arch=$arch (version $RES_VERSION)."
    err "Supported platforms: mac-arm64, mac-x64, linux-x86_64. Manual download: $RELEASE_PAGE"
    return 2
  fi
  RES_SHA="$(manifest_asset_field "$mf" "$RES_ASSET" sha256)" || RES_SHA=""
  RES_SIZE="$(manifest_asset_field "$mf" "$RES_ASSET" size)" || RES_SIZE=""
  if [ -z "$RES_SHA" ] || [ -z "$RES_SIZE" ]; then
    err "Manifest parse failed: asset '$RES_ASSET' missing sha256/size fields."
    return 3
  fi
  if ! printf '%s' "$RES_SHA" | grep -Eq '^[0-9a-f]{64}$'; then
    err "Manifest parse failed: sha256 '$RES_SHA' is not 64 hex chars."
    return 3
  fi
  case "$RES_SIZE" in
    '' | *[!0-9]*)
      err "Manifest parse failed: size '$RES_SIZE' is not a positive integer."
      return 3
      ;;
  esac
  return 0
}

# 优先 sha256sum（Linux），回退 shasum -a 256（macOS 自带）。输出裸哈希。
file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    return 2
  fi
}

# 校验文件哈希：0 匹配 / 1 不匹配或参数非法。哈希比较统一小写。
verify_file_sha256() {
  f="$1"
  want="$2"
  [ -f "$f" ] || {
    err "verify-sha256: file not found: $f"
    return 1
  }
  printf '%s' "$want" | grep -Eq '^[0-9a-fA-F]{64}$' || {
    err "verify-sha256: expected hash is not 64 hex chars: $want"
    return 1
  }
  got="$(file_sha256 "$f")" || die "Cannot compute sha256 (need sha256sum or shasum). Install one and re-run."
  want_lc="$(printf '%s' "$want" | tr 'A-F' 'a-f')"
  [ "$got" = "$want_lc" ]
}

stat_size() {
  # macOS 是 BSD stat（-f %z），Linux 是 GNU stat（-c %s），顺序无关紧要。
  stat -f %z "$1" 2>/dev/null || stat -c %s "$1" 2>/dev/null
}

detect_os_arch() {
  uname_s="$(uname -s)"
  uname_m="$(uname -m)"
  case "$uname_s" in
    Darwin) DETECTED_OS="darwin" ;;
    Linux) DETECTED_OS="linux" ;;
    *)
      err "Unsupported OS: $uname_s. This installer supports macOS and Linux only."
      err "For Windows use install.ps1. Manual download: $RELEASE_PAGE"
      exit 2
      ;;
  esac
  case "$uname_m" in
    arm64 | aarch64) DETECTED_ARCH="arm64" ;;
    x86_64 | amd64) DETECTED_ARCH="x64" ;;
    *)
      err "No TaiJi package for this platform yet: os=$DETECTED_OS arch=$uname_m."
      err "Supported: darwin/arm64, darwin/x64, linux/x64. Manual download: $RELEASE_PAGE"
      exit 2
      ;;
  esac
}

# 取清单并解析资产 → 成功返回 0（RES_* 就绪），1 取清单失败，2/3 透传 resolve_asset。
# 最新版解析按镜像分开：gitcode 先经 API 拿 tag_name 再走版本化清单地址；
# github 用 latest 清单别名；给了 --version 时两个镜像都用版本化地址。
fetch_and_resolve() {
  base="$1"
  mirror_name="$2"
  if [ -n "$VERSION_ARG" ]; then
    manifest_url="$base/download/v$VERSION_ARG/manifest.json"
  elif [ "$mirror_name" = "gitcode" ]; then
    info "Fetching latest release info: $GITCODE_API_LATEST"
    if ! curl -fsSL --connect-timeout 8 --max-time 30 -o "$WORK_DIR/gitcode-latest.json" "$GITCODE_API_LATEST"; then
      err "GitCode latest-release API unreachable or non-200: $GITCODE_API_LATEST"
      return 1
    fi
    latest_ver="$(latest_version_from_api "$WORK_DIR/gitcode-latest.json")"
    latest_ver="${latest_ver#v}"
    if ! printf '%s' "$latest_ver" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
      err "GitCode latest-release API parse failed: no valid top-level tag_name."
      return 3
    fi
    info "Latest release on GitCode: $latest_ver"
    manifest_url="$base/download/v$latest_ver/manifest.json"
  else
    # latest 别名路径段序与版本化不同：releases/latest/download/<文件>，
    # 不能把 latest 拼进 download/ 当版本号。
    manifest_url="$base/latest/download/manifest.json"
  fi
  info "Fetching manifest: $manifest_url"
  if ! curl -fsSL --connect-timeout 8 --max-time 30 -o "$WORK_DIR/manifest.json" "$manifest_url"; then
    err "Mirror unreachable, non-200, or manifest missing: $base"
    return 1
  fi
  resolve_asset "$WORK_DIR/manifest.json" "$DETECTED_OS" "$DETECTED_ARCH"
}

mirror_base() {
  case "$1" in
    gitcode) printf '%s' "$GITCODE_BASE" ;;
    github) printf '%s' "$GITHUB_BASE" ;;
  esac
}

# 安装流程的镜像选择：auto 依次试 gitcode、github，指定镜像只试一个。
# $1 = 取清单并解析的函数（参数 <base> <mirror>），安装流程传 fetch_and_resolve，
# --plan 模式传 plan_fetch——两边走的是同一段选择逻辑。
# 返回：0 成功（MIRROR_BASE 与 RES_* 就绪）/ 2 该平台暂无安装包（与镜像无关，换源无意义）/
# 1 全部失败。
resolve_from_mirrors() {
  fetch="$1"
  if [ "$MIRROR" = "auto" ]; then
    for mirror_name in gitcode github; do
      MIRROR_BASE="$(mirror_base "$mirror_name")"
      rc=0
      "$fetch" "$MIRROR_BASE" "$mirror_name" || rc=$?
      if [ "$rc" -eq 0 ]; then return 0; fi
      if [ "$rc" -eq 2 ]; then return 2; fi
      # github 是最后一个：它也失败时没有「下一个」可换，不再提示换源。
      if [ "$mirror_name" = "gitcode" ]; then err "Falling back to next mirror..."; fi
    done
    return 1
  fi
  MIRROR_BASE="$(mirror_base "$MIRROR")"
  "$fetch" "$MIRROR_BASE" "$MIRROR"
}

# --plan 模式的取清单函数：清单取自本地文件而不是网络；规格写 down 表示该镜像不可达。
plan_fetch() {
  case "$2" in
    gitcode) spec="$PLAN_GITCODE" ;;
    github) spec="$PLAN_GITHUB" ;;
  esac
  if [ "$spec" = "down" ]; then
    err "Mirror unreachable, non-200, or manifest missing: $1"
    return 1
  fi
  resolve_asset "$spec" "$DETECTED_OS" "$DETECTED_ARCH"
}

# 列出正从 $1（bundle 路径）运行的 TaiJi 主进程 PID。只认可执行文件路径落在该 bundle 内的
# 进程：别的副本（比如另一份开发实例、装在别处的旧版）不受安装影响。
running_from() {
  target="$1"
  pids="$(pgrep -x TaiJi 2>/dev/null || true)"
  for pid in $pids; do
    exe="$(ps -o comm= -p "$pid" 2>/dev/null)" || continue
    case "$exe" in
      "$target"/*) printf '%s\n' "$pid" ;;
    esac
  done
}

# macOS 安装目标：TAIJI_INSTALL_DIR 优先，其次 /Applications（不可写时退到 ~/Applications）。
macos_install_target() {
  if [ -n "${TAIJI_INSTALL_DIR:-}" ]; then
    printf '%s/TaiJi.app' "$TAIJI_INSTALL_DIR"
  elif [ -w "/Applications" ]; then
    printf '/Applications/TaiJi.app'
  else
    printf '%s/Applications/TaiJi.app' "$HOME"
  fi
}

# 要替换的 bundle 正在运行时先征得同意：退出 TaiJi 会打断其中正在运行的会话。
# 没有终端可问（管道执行、自动化）就直接中止，不未经同意请求退出。
# 同意过一次（QUIT_APPROVED）后不再重复问。
confirm_quit_if_running() {
  target="$1"
  [ -z "$(running_from "$target")" ] && return 0
  [ "$QUIT_APPROVED" -eq 1 ] && return 0
  err "TaiJi is running from $target. Installing replaces that bundle, so TaiJi has to quit first,"
  err "which interrupts the sessions running inside it."
  # 提示写到终端、答案从终端读：脚本本身可能是 `curl | bash` 从管道喂进来的，stdin 不是终端。
  # 没有可用的终端时打开 /dev/tty 失败，answer 保持为空。
  answer=""
  answer="$(sh -c 'printf "Quit TaiJi and continue? [y/N] " >/dev/tty; read -r reply </dev/tty; printf "%s" "$reply"' 2>/dev/null)" || answer=""
  case "$answer" in
    y | Y | yes | YES)
      QUIT_APPROVED=1
      return 0
      ;;
  esac
  if [ -z "$answer" ]; then
    err "No terminal to ask for confirmation (or no answer). Quit TaiJi (Cmd+Q), then re-run this installer. Nothing was changed."
    return 1
  fi
  err "Install cancelled: TaiJi keeps running. Nothing was changed."
  return 1
}

# 换装前让从 $1（bundle 路径）运行的 TaiJi 退出并轮询确认；绝不 kill。
# 下载期间才启动的实例没有征得同意，不发退出请求。仍在运行 → return 1。
quit_running_app() {
  target="$1"
  [ -z "$(running_from "$target")" ] && return 0
  if [ "$QUIT_APPROVED" -ne 1 ]; then
    err "TaiJi was started from $target while the installer was downloading; it was not asked to quit."
    return 1
  fi
  info "Requesting TaiJi to quit (waiting up to 20s)..."
  osascript -e 'tell application id "com.taiji.app" to quit' >/dev/null 2>&1 || true
  waited=0
  while [ "$waited" -lt 20 ]; do
    [ -z "$(running_from "$target")" ] && return 0
    sleep 1
    waited=$((waited + 1))
  done
  err "TaiJi is still running after 20s. Quit it (Cmd+Q; use Force Quit if it does not go away), then re-run this installer."
  return 1
}

install_macos() {
  dmg="$1"
  MOUNT_POINT="$WORK_DIR/mount"
  mkdir -p "$MOUNT_POINT"
  if ! hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_POINT" "$dmg" >/dev/null; then
    die "Failed to mount the DMG. Manual download: $RELEASE_PAGE"
  fi
  MOUNTED=1

  app_count="$(ls -d "$MOUNT_POINT"/*.app 2>/dev/null | wc -l | tr -d ' ')" || app_count=0
  if [ "$app_count" != "1" ]; then
    die "Expected exactly one .app bundle at the DMG root, found: $app_count. Manual download: $RELEASE_PAGE"
  fi
  app_src="$(ls -d "$MOUNT_POINT"/*.app | head -n 1)"

  target="$(macos_install_target)"
  install_dir="$(dirname "$target")"
  mkdir -p "$install_dir"
  if [ -z "${TAIJI_INSTALL_DIR:-}" ] && [ "$install_dir" != "/Applications" ]; then
    info "/Applications is not writable; installing to $install_dir instead."
  fi

  if ! quit_running_app "$target"; then
    die "Install aborted: quit TaiJi first, then re-run this installer."
  fi

  # 清掉上次中断遗留的安装器私有临时名（. 开头，Finder 不可见）。
  rm -rf "$install_dir"/.TaiJi.app.installer-tmp.* "$install_dir"/.TaiJi.app.old.* 2>/dev/null || true
  staging="$install_dir/.TaiJi.app.installer-tmp.$$"
  if ! ditto "$app_src" "$staging"; then
    die "Failed to copy the app bundle from the DMG. Manual download: $RELEASE_PAGE"
  fi
  # 原子换名：旧包先让位到 .old，新包就位后再删旧；失败则回滚旧包。
  old_dir=""
  if [ -d "$target" ]; then
    old_dir="$install_dir/.TaiJi.app.old.$$"
    if ! mv "$target" "$old_dir"; then
      rm -rf "$staging"
      die "Failed to move the existing installation aside: $target"
    fi
  fi
  if ! mv "$staging" "$target"; then
    if [ -n "$old_dir" ]; then
      mv "$old_dir" "$target"
    fi
    die "Failed to put the new app bundle in place: $target"
  fi
  if [ -n "$old_dir" ]; then
    # 走到这里新包已经就位：旧包删不掉（比如旧包属于别的用户）不算安装失败，只提示手动清理。
    rm -rf "$old_dir" 2>/dev/null || err "Installed, but could not remove the previous bundle. Delete it manually: $old_dir"
  fi
  # 清 quarantine/隔离属性（ditto 会带出 com.apple.quarantine 系属性），失败不致命。
  xattr -cr "$target" 2>/dev/null || true

  hdiutil detach "$MOUNT_POINT" >/dev/null 2>&1 || true
  MOUNTED=0

  info "Installed TaiJi $RES_VERSION -> $target"
  LAUNCH_TARGET="$target"
}

# 输出 $1 目录（递归）内匹配 $2 find 模式的最大文件路径；无匹配或任一环失败时
# 输出空串并返回 0，调用方以空串判断「没有图标」。安装流程与 --largest-file
# 工具模式共用本函数。
# 多文件时 wc -c 会在末尾追加 total 聚合行，值恒大于等于最大单文件，
# 必须排除，否则 sort -rn | head -n 1 选中的是 "total" 这个不存在的路径。
largest_file_in() {
  find "$1" -type f -name "$2" -exec wc -c {} + 2>/dev/null \
    | grep -vE '[[:space:]]total$' \
    | sort -rn | head -n 1 \
    | awk '{ $1 = ""; sub(/^ /, ""); print }' || true
}

install_linux() {
  appimage="$1"
  dest_dir="$HOME/.local/opt/TaiJi"
  dest="$dest_dir/taiji.AppImage"
  bin_link="$HOME/.local/bin/taiji"
  app_dir="$HOME/.local/share/applications"
  desktop_file="$app_dir/taiji.desktop"

  mkdir -p "$dest_dir" "$HOME/.local/bin" "$app_dir"
  if ! mv -f "$appimage" "$dest"; then
    die "Failed to move the AppImage into $dest_dir"
  fi
  chmod +x "$dest"
  ln -sfn "$dest" "$bin_link"

  # 图标可选：从 AppImage 自解出 png 取最大者；失败就不写 Icon= 行（desktop 文件仍合法）。
  icon_line=""
  icon_dir="$WORK_DIR/icon"
  mkdir -p "$icon_dir"
  if (cd "$icon_dir" && "$dest" --appimage-extract '*.png' >/dev/null 2>&1); then
    png="$(largest_file_in "$icon_dir" '*.png')"
    if [ -n "$png" ]; then
      if cp "$png" "$dest_dir/taiji.png" 2>/dev/null; then
        icon_line="Icon=$dest_dir/taiji.png"
      else
        err "NOTE: icon extraction failed; desktop entry has no icon"
      fi
    fi
  fi
  rm -rf "$icon_dir"

  {
    printf '[Desktop Entry]\n'
    printf 'Type=Application\n'
    printf 'Name=TaiJi\n'
    printf 'Exec=%s\n' "$dest"
    printf 'StartupWMClass=TaiJi\n'
    printf 'Categories=Development;\n'
    if [ -n "$icon_line" ]; then printf '%s\n' "$icon_line"; fi
  } >"$desktop_file"

  if [ ! -e /dev/fuse ] && ! command -v fusermount >/dev/null 2>&1 \
    && ! command -v fusermount3 >/dev/null 2>&1; then
    err "NOTE: FUSE was not detected (/dev/fuse missing, no fusermount). The AppImage may fail to start."
    err "Install FUSE (e.g. 'sudo apt install libfuse2'), or run with: APPIMAGE_EXTRACT_AND_RUN=1 $dest"
  fi

  info "Installed TaiJi $RES_VERSION -> $dest (command: $bin_link)"
  LAUNCH_TARGET="$dest"
}

launch_linux() {
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true
  fi
  # stdin 接 /dev/null：脚本可能是 `curl | bash` 从管道读进来的，后台进程若继承这个管道，
  # 会把还没读到的脚本文本吞掉。
  nohup "$LAUNCH_TARGET" >/dev/null 2>&1 </dev/null &
  info "TaiJi launched in background: $LAUNCH_TARGET"
}

install_main() {
  command -v curl >/dev/null 2>&1 \
    || die "curl is required but was not found. Install curl and re-run."
  detect_os_arch

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/taiji-install.XXXXXX")"

  rc=0
  resolve_from_mirrors fetch_and_resolve || rc=$?
  if [ "$rc" -eq 2 ]; then
    die "No TaiJi package for this platform; nothing was installed. Manual download: $RELEASE_PAGE" 2
  fi
  if [ "$rc" -ne 0 ]; then
    if [ "$MIRROR" = "auto" ]; then
      die "All mirrors failed (network error, non-200, or bad manifest). Manual download: $RELEASE_PAGE"
    fi
    die "Mirror '$MIRROR' failed (connection, non-200, or manifest parse). Re-run with a different --mirror, or manual download: $RELEASE_PAGE"
  fi

  # 下载之前先确认：要替换的 bundle 正在运行时，征得同意再往下走，免得白下载一次安装包。
  if [ "$DETECTED_OS" = "darwin" ]; then
    confirm_quit_if_running "$(macos_install_target)" || exit 1
  fi

  asset_url="$MIRROR_BASE/download/v$RES_VERSION/$RES_ASSET"
  info "Installing TaiJi $RES_VERSION ($RES_ASSET)"
  info "Downloading $asset_url"
  dest_file="$WORK_DIR/$RES_ASSET"
  if ! curl -fsSL --connect-timeout 8 --max-time 1800 -o "$dest_file" "$asset_url"; then
    rm -f "$dest_file"
    die "Download failed. Manual download: $asset_url"
  fi

  actual_size="$(stat_size "$dest_file")" || die "Cannot read downloaded file size."
  if [ "$actual_size" != "$RES_SIZE" ]; then
    rm -f "$dest_file"
    die "Downloaded file size mismatch (expected $RES_SIZE, got $actual_size). Re-run, or manual download: $asset_url"
  fi
  if ! verify_file_sha256 "$dest_file" "$RES_SHA"; then
    rm -f "$dest_file"
    die "SHA256 mismatch for $RES_ASSET (corrupted download?). Re-run, or manual download: $asset_url"
  fi
  info "Checksum OK ($RES_ASSET)"

  if [ "$DETECTED_OS" = "darwin" ]; then
    install_macos "$dest_file"
  else
    install_linux "$dest_file"
  fi

  if [ "$NO_LAUNCH" -eq 1 ]; then
    info "Skipping launch (--no-launch)."
  elif [ "$DETECTED_OS" = "darwin" ]; then
    # 启动失败不算安装失败：装是装好了，给出手动入口即可。
    open -a "$LAUNCH_TARGET" || err "Launch failed; start TaiJi manually: $LAUNCH_TARGET"
  else
    launch_linux
  fi
  info "Done. TaiJi $RES_VERSION installed."
}

# ---- 参数解析 ----
while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || {
        err "--version requires a value (X.Y.Z)."
        usage
        exit 2
      }
      VERSION_ARG="$2"
      shift 2
      ;;
    --mirror)
      [ $# -ge 2 ] || {
        err "--mirror requires a value (gitcode|github|auto)."
        usage
        exit 2
      }
      case "$2" in
        gitcode | github | auto) MIRROR="$2" ;;
        *)
          err "Invalid --mirror value: $2 (expected gitcode|github|auto)."
          usage
          exit 2
          ;;
      esac
      shift 2
      ;;
    --no-launch)
      NO_LAUNCH=1
      shift
      ;;
    --resolve)
      TOOL_RESOLVE=1
      shift
      break
      ;;
    --verify-sha256)
      TOOL_VERIFY=1
      shift
      break
      ;;
    --latest-tag)
      TOOL_LATEST_TAG=1
      shift
      break
      ;;
    --plan)
      TOOL_PLAN=1
      shift
      break
      ;;
    --largest-file)
      TOOL_LARGEST_FILE=1
      shift
      break
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      err "Unknown option: $1"
      usage
      exit 2
      ;;
  esac
done

if [ -n "$VERSION_ARG" ]; then
  printf '%s' "$VERSION_ARG" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
    || die "--version expects X.Y.Z, got: $VERSION_ARG" 2
fi

if [ "$TOOL_RESOLVE" -eq 1 ]; then
  if [ $# -ne 3 ]; then
    usage
    exit 2
  fi
  [ -f "$1" ] || die "Manifest file not found: $1"
  rc=0
  resolve_asset "$1" "$2" "$3" || rc=$?
  if [ "$rc" -ne 0 ]; then
    exit "$rc"
  fi
  printf 'version=%s\n' "$RES_VERSION"
  printf 'asset=%s\n' "$RES_ASSET"
  printf 'sha256=%s\n' "$RES_SHA"
  printf 'size=%s\n' "$RES_SIZE"
  exit 0
fi

if [ "$TOOL_VERIFY" -eq 1 ]; then
  if [ $# -ne 2 ]; then
    usage
    exit 2
  fi
  if verify_file_sha256 "$1" "$2"; then
    info "OK: sha256 matches"
    exit 0
  fi
  err "MISMATCH: sha256 of '$1' differs from the expected value"
  exit 1
fi

if [ "$TOOL_LATEST_TAG" -eq 1 ]; then
  if [ $# -ne 1 ]; then
    usage
    exit 2
  fi
  [ -f "$1" ] || die "API JSON file not found: $1"
  tag="$(latest_version_from_api "$1")"
  tag="${tag#v}"
  if ! printf '%s' "$tag" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    die "GitCode latest-release API parse failed: no valid top-level tag_name (got: '$tag')."
  fi
  printf 'version=%s\n' "$tag"
  exit 0
fi

if [ "$TOOL_PLAN" -eq 1 ]; then
  if [ $# -lt 2 ]; then
    usage
    exit 2
  fi
  PLAN_GITCODE="$1"
  PLAN_GITHUB="$2"
  for spec in "$PLAN_GITCODE" "$PLAN_GITHUB"; do
    if [ "$spec" != "down" ] && [ ! -f "$spec" ]; then
      die "Manifest file not found: $spec (use 'down' to simulate an unreachable mirror)"
    fi
  done
  if [ $# -ge 4 ]; then
    DETECTED_OS="$3"
    DETECTED_ARCH="$4"
  else
    detect_os_arch
  fi
  rc=0
  resolve_from_mirrors plan_fetch || rc=$?
  if [ "$rc" -ne 0 ]; then
    exit "$rc"
  fi
  printf 'base=%s\n' "$MIRROR_BASE"
  printf 'version=%s\n' "$RES_VERSION"
  printf 'asset=%s\n' "$RES_ASSET"
  printf 'sha256=%s\n' "$RES_SHA"
  printf 'size=%s\n' "$RES_SIZE"
  exit 0
fi

if [ "$TOOL_LARGEST_FILE" -eq 1 ]; then
  if [ $# -lt 1 ] || [ $# -gt 2 ]; then
    usage
    exit 2
  fi
  [ -d "$1" ] || die "Directory not found: $1"
  printf 'file=%s\n' "$(largest_file_in "$1" "${2:-*.png}")"
  exit 0
fi

install_main
