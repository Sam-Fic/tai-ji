/**
 * W4 host-bridge 合包字面量/资源 parity 回归（case-h-host-bridge-literals-01）：
 * customType / ARTIFACT_MARKER / 内部命令名 / 包名 / skill 可达性逐字不变。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ARTIFACT_MARKER, SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import { describe, expect, it } from "vitest";

import { PI_HOST_BRIDGE_PACKAGE_NAME } from "../../index.ts";
import { SYSTEM_PROMPT_CUSTOM_TYPE, PRESET_FALLBACK_ENV_KEYS } from "../trace/types.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("W4 pi-host-bridge 合包字面量 parity", () => {
  it("customType / marker / 包名逐字不变", () => {
    expect(SYSTEM_PROMPT_CUSTOM_TYPE).toBe("taiji:system-prompt");
    expect(ARTIFACT_MARKER).toBe("\x00TAIJI_ARTIFACT");
    expect(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE).toBe("session-manager:cross-session-send");
    expect(PI_HOST_BRIDGE_PACKAGE_NAME).toBe("@zhushanwen/pi-host-bridge");
    expect(PRESET_FALLBACK_ENV_KEYS).toEqual({ FROM: "TAIJI_PRESET_FALLBACK_FROM", TO: "TAIJI_PRESET_FALLBACK_TO" });
  });

  it("host-commands 内部命令字面量保留（含 __taiji_cross_session_send__）", () => {
    const src = readFileSync(resolve(PKG_DIR, "src/internals/host-commands.ts"), "utf8");
    expect(src).toContain('"__taiji_get_system_prompt__"');
    expect(src).toContain("__taiji_nav__");
    expect(src).toContain("__taiji_cross_session_send__");
    expect(src).toContain("taiji:current-system-prompt");
    expect(src).toContain("taiji:revoked");
    expect(src).toContain("taiji:edited");
  });

  it("artifact skill 可达且 name 不变", () => {
    const skill = resolve(PKG_DIR, "skills/artifact-ext-config/SKILL.md");
    expect(existsSync(skill)).toBe(true);
    expect(readFileSync(skill, "utf8")).toContain("name: artifact-ext-config");
  });

  it("package.json 声明 role=taiji / skills / 子开关声明来源在 M", () => {
    const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
      name: string;
      taiji?: { role?: string };
      pi?: { skills?: string[] };
    };
    expect(pkg.name).toBe("@zhushanwen/pi-host-bridge");
    expect(pkg.taiji?.role).toBe("taiji");
    expect(pkg.pi?.skills).toEqual(["./skills"]);
  });
});
