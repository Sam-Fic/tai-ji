// no-ask 孙进程快照 env 键的跨包对拍（漂移防线）。
//
// 键名两端：
//   - 规范名（读侧）：@zhushanwen/extension-protocol no-ask.ts 的 TAIJI_AGENT_NO_ASK
//     （isNoAskActive 按它读孙进程快照）；
//   - 写侧本地副本：@zhushanwen/pi-subagent-cli constants.ts 的 NO_ASK_ENV_VAR
//     （buildChildEnv 按它写 "1"；该包依赖面不含 extension-protocol，无法直引）。
//
// 两侧各自是「本地单源」——等值没有任何编译期约束，靠本测试钉住。任一侧改名
// 而另一侧未同步时本测试红，防止快照键静默漂移（写侧写了读侧不认识的名 = 全托管
// 在孙进程内静默失效，fail-open 方向的错误无报警面）。
import { describe, expect, it } from "vitest";
import { TAIJI_AGENT_NO_ASK } from "@zhushanwen/extension-protocol";
import { NO_ASK_ENV_VAR } from "@zhushanwen/pi-subagent-cli";

describe("no-ask 快照 env 键跨包对拍", () => {
  it("extension-protocol 规范名 === pi-subagent-cli 写侧副本", () => {
    expect(NO_ASK_ENV_VAR).toBe(TAIJI_AGENT_NO_ASK);
    // 值本身也是契约（子进程 env 键名走 execve 继承，与源码标识符无关）
    expect(TAIJI_AGENT_NO_ASK).toBe("TAIJI_AGENT_NO_ASK");
  });
});
