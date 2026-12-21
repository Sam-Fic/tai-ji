#!/usr/bin/env python3
"""
services 层 infra 直接 import 检查（C-comm-03）——落实 runtime 三层设计「services 层 IO 一律经 port」。

规则（规格 SSOT：docs/architecture/runtime-layering.md 第二部分「跨切面例外」）：
  扫描 packages/runtime/src/services/ 的 .ts 源码（排除 *.test.ts 与 __tests__/），
  value import（排除 import type）中 from 路径含 /infra/ 且目标模块不在白名单 → 违规。
  import type 豁免（与 check_no_service_cycle.py 同理：接口依赖不造成运行时耦合）。

白名单（受控例外，分两个集合，判定取并集）：
  文档登记模块 = docs/architecture/runtime-layering.md §3「跨切面例外」表登记的全部模块；
    权威表与机器对账（§3 表 ↔ DOCUMENTED_MODULES 双向一致，漂移即红）见
    check_layering_registry_sync.py——本 docstring 不手抄模块清单与数量（历次增补均由
    行内注释单独登记，手抄数必然滞后）。
  现状基线债 = BASELINE_MODULES 集合本身（见下方定义，每项的登记日期与收编理由随条目
    行内注释）——待专项收编（经 port 或明确豁免理由后逐项移除），新增 infra value import
    直接拦。

退出码: 0 通过 / 2 违规
"""

from __future__ import annotations
import re
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SERVICES_ROOT = PROJECT_ROOT / "packages/runtime/src/services"

# 受控例外分两个语义集合（S2②：集合拆分使「文档登记 ↔ runtime-layering §3 表行」可机器对账，
# 对账器 = check-layering-registry-sync.py，双向漂移即红——MF-5-1 形态的检查化覆盖）：
# DOCUMENTED_MODULES = runtime-layering.md §3「跨切面例外」表登记的模块（增删须同步 §3 表）
# BASELINE_MODULES = 现状基线债（不在 §3 表，待 ports 收编，见 docstring）
DOCUMENTED_MODULES = {
    # 文档登记（runtime-layering「跨切面例外」§3 表行 ①②③③b-③f）
    "logger",
    "pi-paths",
    "git-status-parser",
    "ignore-parser",
    # crash-log：崩溃登记 writer（crash-forensics-and-watchdog 设计 D1），logger 类横切
    # 关注点——无业务语义、process-wide 单例、best-effort 决策点双写（写失败不抛进业务链），
    # 2026-09-11 随 E 组取证链落地列入（同 logger「为它定义 port 只会增加无意义的间接层」裁决）
    "crash-log",
    # mem-pressure：os 级内存压力即时查询（crash-forensics-and-watchdog 设计 D3 高水位延迟 /
    # D4 采样形态裁决，u5 交付、u7c 消费），logger 类横切关注点——无业务语义、无状态（每次
    # 调用重新读 os，零采样环/缓存）、只读（node:os + /proc + sysctl，无副作用、查询永不
    # reject），2026-09-11 随 E 组恢复链落地列入（同 crash-log 裁决：port 只增加无意义
    # 间接层）
    "mem-pressure",
    # crash-correlation：崩溃时刻的机器检查只读取证查询（crash-forensics-and-watchdog 设计 D10，
    # 2026-09-20 连坐崩溃实证后落地），mem-pressure 同款横切关注点——无业务语义、无状态、
    # 只读（ps 进程表 + log show 系统日志，spawn-env-boundary 白名单豁免的同族只读探测）、
    # best-effort 永不 reject（无 sink 不采样）；session-service pi crash 登记行消费
    # captureMachinePiDigest（同 mem-pressure 由 D 系列消费先例）
    # 登记同步见 docs/architecture/runtime-layering.md §3 ③f
    "crash-correlation",
    # git-repo-resolver（2026-09-17）：无状态只读 walk-up 路径解析（fs 只读遍历，无副作用、
    # 查询不 reject），同 mem-pressure 裁决形态——IGitRepoResolver port 已存在且注入可用，
    # value import 仅为注入缺省实例服务（repo-observer sharedRepoObserver 单例 +
    # git-state-service fallback 两处构造点），为此定义 factory port 只增加无意义间接层。
    # 登记同步见 docs/architecture/runtime-layering.md §3 ③d
    "git-repo-resolver",
    # argv-redact（2026-09-19，模式体系 argv 脱敏）：kernel 类纯函数（无状态、无 IO、无副作用，
    # 纯字符串/数组遮蔽），services 侧消费方仅 reap-orphan-pi 的 crash log 摘要出口——
    # 「日志回显前蔽值」属 logger 类横切关注点，与 crash-log / mem-pressure 同裁决形态：
    # 为它定义 port 只会增加无意义间接层（遮蔽是写日志的前置纯变换，非可替换的 IO 能力）。
    "argv-redact",
# 登记同步见 docs/architecture/runtime-layering.md §3 ③e
    # infra/pi 门面族四模块（2026-10-04，pi1-disposition 设计 D2①/D5①⑥/D15.1 落地登记）：
    # 全部 kernel 类纯函数/纯常量（无状态、无 IO、无副作用）——协议常量与解析（pi-protocol：
    # PI_EVENT 词表 + 命令清单解析 + disposition 归一）、拒绝分型文案（pi-rejection）、
    # 结构化字段派生（event-adapter）、thinking 档位词表（thinking-levels）。services 消费它们
    # 是 pi 1.0 对齐设计的显式结构（pi 词汇合法持有点清单 D5 的「翻译层」就是这些门面），
    # 为纯常量/纯函数定义 port 只会增加无意义间接层，同 argv-redact 裁决形态。
    "pi-protocol",
    "pi-rejection",
    "event-adapter",
    "thinking-levels",
# 登记同步见 docs/architecture/runtime-layering.md §3 ③g
    # entry-tree-builder（2026-10-29，session-cold-switch-perf u1 尾读 sidecar 回填）：
    # kernel 类纯函数（无状态、无 IO、无副作用，输入全参数注入：converted Message[] /
    # custom entries / scoped entries / segments metadata 四参就地内存回填）——services 侧
    # 消费方仅 session-history 的尾读窗口（backfillConvertedSegments 单源复用全量路径
    # backfillSegments 三件套，防双轨实现漂移），为纯内存数组变换定义 port 只会增加
    # 无意义间接层，同 argv-redact / pi-protocol 门面族裁决形态。
    # 登记同步见 docs/architecture/runtime-layering.md §3 ③h
    "entry-tree-builder",
    # turn-index-types（2026-11-03，turn-boundary-index）：kernel 类纯常量 + 纯函数 + 契约
    # 类型（无状态、无 IO、无副作用：TURN_INDEX_VERSION 常量、索引契约接口三件、
    # parseTurnIndexContent 字符串收窄 guard / snapshotToTurnIndexFile / turnIndexFileToSnapshot
    # 纯对象变换，grep 核实文件零 import 语句）——services 侧消费方仅 turn-index-store
    # （sidecar 读写时的收窄与序列化变换），为纯函数定义 port 只会增加无意义间接层，
    # 同 argv-redact / pi-protocol 门面族裁决形态；扫描原语 turn-index-scanner 含文件 IO
    # 不属本豁免，走 ITurnIndexScanner port（services/ports/turn-index-scanner.ts）注入。
    # 登记同步见 docs/architecture/runtime-layering.md §3 ③i
    "turn-index-types",
    # prompt-template（2026-12-21，消息域收敛 review 修复 S-1-8 下沉 infra/pi）：pi 镜像
    # kernel 族（parseCommandArgs / substituteArgs 逐字窄镜像 pi dist/core/prompt-templates.js）
    # + 只读模板文件读取（readFileSync，③d git-repo-resolver 同族只读形态）——pi 词汇合法
    # 持有点须居 infra/pi（AGENTS.md 规则 5），services 消费方仅 message-dispatcher（受理段
    # 模板展开）。登记同步见 docs/architecture/runtime-layering.md §3 ③j
    "prompt-template",

}

# 现状基线债（不在 §3 表；每项的裁决注释保留原位，待 ports 收编后移除）
BASELINE_MODULES = {
    # 现状基线（2026-08-22，待专项治理收编或正式豁免）
    "session-file-utils",
    "session-entry-mapper",
    "pi-provider-store",
    "session-attach-assert",
    "message-converter",
    "file-change-reconciler",
    # sidecar-binding-sync 注册表 SSOT（2026-08-26）：纯声明+纯函数，同 session-file-utils 族随 R3 收编
    "session-binding-fields",
    # 外部会话扫描域（import-session 2026-09-02）：scanExternalSessions + 缓存 + 批常量，
    # 纯函数（fs/promises 全注入路径参数，无模块级服务状态副作用），自 session-file-utils 抽出
    # （Gate A lint max-lines 拆分），同族受控例外随 R3 收编
    "session-file-external-scan",
    # spawn-env 出站契约构建器（2026-08-27）：纯函数（env 全 DI 不触 process.env），
    # terminal-service / plugin-host-process 消费 buildOutboundChildEnv 组装子进程 env
    # （env-propagation-boundary 设计 C-proc-09），同族随 R3 收编
    "spawn-env",
    # session-file-locator（2026-10-24，u-w2-getstate / session-identity-visibility-state）：
    # getState 冷读三支定位（主会话两段扫描 + btw 线存储树布局兜底），自 session-file-utils
    # 拆出（max-lines 软上限；本模块只做「按 id 找文件路径」一类事，与 sidecar IO / 扫描实现
    # 各自单文件一概念）。fs 只读三支 + scanPiSessions force 全扫（spawn 风险点 3：禁
    # withEphemeralPi）。services 侧消费方 ×2：① session-state-projection 的冷读 query deps
    # （SessionStateQueryDeps 已留窄注入缝——locateMainSessionFileFromCache/Disk/
    # locateBtwLineFile 三注入项 docstring 已注明生产绑定目标，端口收编随 R3）；
    # ② file-service 直引 findBtwLineFileByLayout（file-service.ts import 块，dmg-r1-5
    # 同源新增：startup-readiness U4/D5 纯读两级解析第二级的 btw 布局定位源）。同
    # session-file-external-scan 族：max-lines 拆分 + 同族受控例外随 R3 收编。
    "session-file-locator",
    # session-model-tail-read（2026-10-07，dmg-r1-5）：session JSONL 的 model_change 显式
    # 热切尾读提取器（subagent-model-switch §7.2「实际执行事实权威」），自 services 层
    # subagent-engine-history 手写尾读下沉收敛（pi entry 词汇合法持有点纪律）——扫描骨架
    # 复用 session-file-utils 的 scanJsonlFromTail（infra 内部单向），同 session-file-utils
    # 族随 R3 收编
    "session-model-tail-read",
}

# 检查判定用并集（行为与拆分前一致）
ALLOWED_MODULES = DOCUMENTED_MODULES | BASELINE_MODULES

# value import 行（import { X } from '...infra/...'；import type 豁免）
IMPORT_RE = re.compile(r"""^\s*import\s+\{[^}]*\}\s+from\s+['"]([^'"]*infra/[^'"]+)['"]""", re.MULTILINE)


def staged_files() -> set[str] | None:
    """暂存区文件清单（仓库根相对 posix 路径）。非 git 环境返回 None = 回退全目录扫描。"""
    import subprocess

    try:
        out = subprocess.run(
            ["git", "diff", "--cached", "--name-only", "-z"],
            capture_output=True, cwd=PROJECT_ROOT,
        )
    except OSError:
        return None
    if out.returncode != 0:
        return None
    return {p for p in out.stdout.decode("utf-8", errors="replace").split("\0") if p}


def main() -> int:
    staged = staged_files()
    violations = []
    scanned = 0
    for f in sorted(SERVICES_ROOT.rglob("*.ts")):
        if f.name.endswith(".test.ts") or "__tests__" in f.parts:
            continue
        rel = f.relative_to(PROJECT_ROOT).as_posix()
        if staged is not None:
            if rel not in staged:
                continue
            if not f.exists():  # staged 删除项无可扫描内容
                continue
        scanned += 1
        for m in IMPORT_RE.finditer(f.read_text(encoding="utf-8", errors="replace")):
            module = Path(m.group(1)).stem
            if module not in ALLOWED_MODULES:
                violations.append(f"{rel}: value import infra/{module}（services 层 IO 须经 port 接口）")

    if staged is not None and scanned == 0:
        print("[check_services_infra_import] staged 无 services 规则目录文件，跳过扫描")
        return 0
    if violations:
        print("[check_services_infra_import] services 层存在白名单外的 infra value import（三层设计「跨切面例外」）：")
        for v in violations:
            print(f"  - {v}")
        print("修复方向：在 services/ports 定义接口，infra 层实现后经构造注入；纯函数例外归 kernel 类并登记白名单。")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
