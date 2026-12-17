#!/usr/bin/env bash
# 修复锁定 reproCmd 包装器（prune 机器变异用）。
#
# 为什么需要：vitest `-t <子串>` 零命中时 exit 0（全部 skipped）——直接拿它当变异门禁的
# reproCmd，「删保护行」与「用例名写错」都绿，变异体恒存活。本包装器要求**至少 1 条通过**，
# 否则 exit 2（与「断言失败 exit 1」区分：2 = 锁定失效，门禁红灯需人看）。
#
# 用法：bash scripts/perf-probes/lib/vitest-lock.sh <包目录(相对仓根)> <测试文件> <-t 子串> [-t 子串2 ...]
#   多个 -t 为「与」关系（同一文件内多次过滤各自要求 ≥1 通过）。
# 用例：prune-findings.json 的 reproCmd（HOST_REPRO 锁定表）。
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
pkg="$root/$1"; file="$2"; shift 2
cd "$pkg"
for pattern in "$@"; do
  out="$(npx vitest run "$file" -t "$pattern" 2>&1 || true)"
  passed="$(printf '%s\n' "$out" | grep -oE 'Tests +[0-9]+ passed' | grep -oE '[0-9]+' | head -1 || true)"
  if [ -z "$passed" ] || [ "$passed" = "0" ]; then
    echo "VITEST_LOCK_BROKEN pkg=$1 file=$file -t=$pattern (0 passed — 用例名漂移或被变异体杀死)" >&2
    if printf '%s\n' "$out" | grep -qE "FAIL |AssertionError"; then exit 1; fi
    exit 2
  fi
done
echo "VITEST_LOCK_OK $file passed=$passed"
