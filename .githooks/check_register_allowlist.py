#!/usr/bin/env python3
"""
注册表注入调用点白名单检查（约束 C-ext-32）。原「模型可见性投喂单点」语义已改写为
注册表注入白名单，保留的语义 = 「谁允许写 pi 注册表」。

规则：全仓 `extensions/` 下 `registerProvider` / `registerNativeProvider` /
`registerVirtualModel` 的**调用点**只允许出现在白名单包内；白名单外出现即红。

  - extensions/universal/provider/ —— 合并包 @zhushanwen/pi-provider（W6：
    provider-aggregation + provider-live-sync + network-proxy + retry-rules），
    两类合法注入点都在包内：
    · 实例注册桥（src/live-sync/instances-bridge.ts）——扩展工厂期与 session_start
      对账期经 pi.registerProvider 注册 taiji 的 provider 实例（同 id 首实例只覆写
      凭据、后缀实例显式携带模型清单）；同包 refresh 链（models.json 存在性护栏 +
      modelRegistry.refresh）不写注册表。
    [HISTORICAL] 本白名单原承载「模型可见性投喂单点」（src/catalog-bridge.ts 把
    taiji 目录缓存注入 pi 注册表）；该通道 2026-12-13 删除——pi 自身 `withRemoteCatalog`
    已合并 pi.dev 目录，注入反而以映射替换语义挤掉 models.json 自定义模型。

    · 模型路由（aggregation，src/aggregation/index.ts）——路由执行入口，
      **非可见性投喂**。经 pi.registerVirtualModel 注册的是 AGGREGATION_PROVIDER_ID
      ('aggregation'，packages/extension-protocol/src/aggregation.ts 专有命名空间) 的路由
      虚拟模型；route 回调在请求期经 ctx.modelRegistry.find 解析物理端点，物理模型
      可见性由 pi 自身（内置目录 + models.json）提供，本包不写 taiji 目录缓存。数据源 =
      providers.json routes 域（用户路由配置，AggregationRoutesFile 唯一权威）。

为什么禁「白名单外新开注入点」：pi 进程注册表是模型可见性的唯一执行侧事实源，
它的全部消费方（--model 解析 / rpc set_model / rename / smart-context /
permission 分类器 / scheduler / subagent 模型校验）零改动即受益于注册表内容。
新开注入点 = 制造第二写入方，两侧数据各自演化后「展示可见 ≠ 执行可用」在该
子集反向复现；pi 的 extension 层又是映射替换语义，注入集即最终可见集合，
新注入点还会静默覆盖 models.json 的同名 provider 定义。

测试目录排除（`__tests__/`、`tests/`）：仓内既有测试 mock 桩是白名单外的
**合法引用**，不属注入调用点——structured-output `tests/mock-pi-fixture.ts`
的 `registerProvider: vi.fn()` / `registerVirtualModel: vi.fn()` 都是对 pi API
的桩化，不是真实注入。不排除会对既有测试资产误报红。**禁止删除本排除规则**——
新增测试 mock 桩同样落在排除范围内。

扫描口径：
  - 文件类型 = .ts / .mts / .cts / .js / .mjs（排除 .d.ts 声明文件）；
  - 先剥离注释（行注释 // 与块注释 /* */），注释与文档提及不计命中；
  - 命中形态 = 标识符后紧跟 `(` 的**调用**；接口方法签名与方法实现
    （`registerProvider(...): void` / `registerProvider(...) {`，闭合括号后
    紧跟 `:` 或 `{`）判为声明、不计命中；
  - 已知盲区（漏报，当前仓内零触发）：调用嵌于表达式位置、闭合括号后
    首字符恰为 `:` 或 `{` 的形态不计命中——典型 = 三元真分支
    （`const x = c ? pi.registerProvider("p", {}) : null;`，`:` 被当成
    接口签名返回类型标注）。`{` 后随的合法调用形态暂不存在（块语句前
    必有 `;` 或 `)`），实际盲区面 = `:` 三元分支。守卫对既有调用形态
    （语句位置 / 赋值右侧以 `;` 结尾）无盲区；新增此类形态的代码靠 CR
    对照本口径把关。
  - 全仓扫描（不走 staged 过滤）——白名单是包粒度全集，与提交范围无关，
    确定性语义便于 CI 与本地同口径复跑。

零第三方依赖（纯标准库）。实测 ~0.1s 量级（数百个源文件，extensions/ 全量扫描，
已排除 __tests__/ 与 tests/ 目录）——精确计数随分支演化漂移，以脚本运行输出为准。

退出码: 0 通过 / 1 发现白名单外调用点
"""

from __future__ import annotations
import re
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SCAN_ROOT = PROJECT_ROOT / "extensions"

# 白名单（包/路径粒度，前缀按仓库根相对 posix 路径判定）
WHITELIST_PREFIXES = (
    "extensions/universal/provider/",
)

# 测试目录排除（路径片段判定，任意层级命中即排除）
TEST_DIR_NAMES = ("__tests__", "tests")

SCAN_SUFFIXES = (".ts", ".mts", ".cts", ".js", ".mjs")

# 调用点词表：注入 pi 注册表的三个官方扩展点
REGISTER_RE = re.compile(r"\b(registerProvider|registerNativeProvider|registerVirtualModel)\s*\(")


def strip_comments(text: str) -> str:
    """剥离块注释与行注释——**原位替换为空格**（保留长度与换行），使剥离后文本的
    偏移与行号和原文逐字对应，违规明细报的行号可直接定位到源文件。

    保守近似：字符串字面量内的 // 不处理（URL 等会被截断为空格，同
    .githooks/check_pi_type_leak.py 口径）——调用点命中已足够精确。
    """

    def blank(m: re.Match) -> str:
        return "".join("\n" if c == "\n" else " " for c in m.group(0))

    text = re.sub(r"/\*.*?\*/", blank, text, flags=re.DOTALL)
    text = re.sub(r"/\*.*$", blank, text, flags=re.DOTALL)
    out_lines = []
    for line in text.split("\n"):
        idx = line.find("//")
        if idx != -1:
            line = line[:idx] + " " * (len(line) - idx)
        out_lines.append(line)
    return "\n".join(out_lines)


def is_declaration(text: str, open_paren: int) -> bool:
    """判定 `NAME(` 是声明还是调用：从开括号按深度找到配对闭括号，看其后首个
    非空白字符——`:`（接口方法签名的返回类型标注）或 `{`（方法实现体）即声明。

    实参内的对象字面量（`registerProvider(model.provider, { ... })`）在括号
    深度内，不影响闭括号定位。

    已知漏报盲区（非「宁可误报不漏报」的完备近似）：调用闭合括号后首字符
    为 `:` 或 `{` 的表达式位置形态（三元真分支）会被误判为声明——见头注释
    「扫描口径」的已知盲区条目，当前仓内零触发，登记防误判检查无死角。
    """
    depth = 0
    i = open_paren
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                break
        i += 1
    if i >= n:
        # 括号未闭合（截断/异常形态）——保守判为调用，宁可误报不漏报
        return False
    j = i + 1
    while j < n and text[j] in " \t\r\n":
        j += 1
    return j < n and text[j] in ":{"


def line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def main() -> int:
    if not SCAN_ROOT.is_dir():
        print(f"[check_register_allowlist] 扫描根不存在: {SCAN_ROOT}")
        return 1

    started = time.perf_counter()
    violations: list[str] = []
    scanned = 0
    whitelisted_hits = 0

    for f in sorted(SCAN_ROOT.rglob("*")):
        if not f.is_file() or f.suffix not in SCAN_SUFFIXES:
            continue
        if f.name.endswith(".d.ts"):
            continue
        rel = f.relative_to(PROJECT_ROOT).as_posix()
        if any(part in TEST_DIR_NAMES for part in f.parts):
            continue
        scanned += 1
        stripped = strip_comments(f.read_text(encoding="utf-8", errors="replace"))
        in_whitelist = rel.startswith(WHITELIST_PREFIXES)
        for m in REGISTER_RE.finditer(stripped):
            if is_declaration(stripped, m.end() - 1):
                continue
            if in_whitelist:
                whitelisted_hits += 1
                continue
            violations.append(
                f"{rel}:{line_of(stripped, m.start())}: `{m.group(1)}` 调用点"
                f"（注册表注入白名单 = @zhushanwen/pi-provider，C-ext-32）"
            )

    elapsed = time.perf_counter() - started
    print(
        f"[check_register_allowlist] 扫描 {scanned} 个源文件（extensions/，已排除测试目录），"
        f"白名单内命中 {whitelisted_hits} 处，耗时 {elapsed:.2f}s"
    )

    if violations:
        print(
            "[check_register_allowlist] 发现白名单外的注册表注入调用点"
            "（docs/constraints.json C-ext-32：白名单 = @zhushanwen/pi-provider）："
        )
        for v in violations:
            print(f"  ✗ {v}")
        print(
            "[FIX] 扩展需要模型一律查 pi 注册表；用户自定义模型应写 models.json"
            "（pi 自己会叠加），不要用 registerProvider 造第二份可见性。"
            "禁止自行注入或静默降级扩大化。"
        )
        print(
            "[FIX] 确属合法新注入点（语义非可见性投喂，如执行通道临时覆写）："
            "在 .githooks/check_register_allowlist.py 的 WHITELIST_PREFIXES "
            "登记包路径并在头注释写明语义区分，同步 docs/constraints.json C-ext-32。"
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
