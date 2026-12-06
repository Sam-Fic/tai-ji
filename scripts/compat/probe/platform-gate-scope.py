#!/usr/bin/env python3
"""B-P9：平台分叉门禁的端口作用域与文档登记对账。"""
from __future__ import annotations

import importlib.util
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
HOOK = ROOT / ".githooks/check_platform_divergences.py"
PORT_GLOBS = (
    "apps/electron/main/supervisor/process-tree/*",
    "packages/runtime/src/infra/subagent-control/endpoint/*",
    "apps/electron/main/update/platform-updater.ts",
)


def run(*args: str, cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, cwd=cwd, text=True, capture_output=True)


def main() -> None:
    spec = importlib.util.spec_from_file_location("platform_divergences", HOOK)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    entries = module.PLATFORM_SITE_ALLOWLIST
    has_ports = all(any(fnmatch == glob for fnmatch, _ in entries) for glob in PORT_GLOBS)
    has_ports = has_ports and any(path == "packages/shared/src/fs-semantics.ts" for path, _ in entries)
    assert has_ports
    print("allowlist-has-port-files=1")

    removed = all(glob not in {path for path, _ in entries} for glob in (
        "apps/electron/main/update/*",
        "apps/electron/main/supervisor/*",
    ))
    assert removed
    print("dir-globs-removed=1")

    with tempfile.TemporaryDirectory(prefix="platform-gate-scope-") as raw:
        repo = Path(raw)
        assert run("git", "init", "-q", cwd=repo).returncode == 0
        hook = repo / HOOK.relative_to(ROOT)
        hook.parent.mkdir(parents=True)
        hook.write_text(HOOK.read_text(encoding="utf-8"), encoding="utf-8")
        branch = "if (process.platform === 'linux') { /* injected */ }\n"
        cases = (
            ("apps/electron/main/update/orchestrator.ts", 1, "orchestrator-branch=red"),
            ("apps/electron/main/supervisor/process-tree/index.ts", 0, "port-file-branch=green"),
        )
        for relative, expected, marker in cases:
            target = repo / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(branch, encoding="utf-8")
            assert run("git", "add", "-f", relative, str(hook), cwd=repo).returncode == 0
            result = run("python3", str(hook), cwd=repo)
            assert result.returncode == expected, result.stdout + result.stderr
            print(marker)
            assert run("git", "reset", "-q", cwd=repo).returncode == 0

    doc = (ROOT / "docs/architecture/cross-platform-divergences.md").read_text(encoding="utf-8")
    section = doc.split("## 七、进程 / 环境 / 更新", 1)[1].split("## 八、", 1)[0]
    assert "升级与进程编排" in section
    assert all(term in section for term in ("ProcessTreeOps", "IpcEndpoint", "FsSemantics"))
    print("divergence-doc-section=present")


if __name__ == "__main__":
    main()
