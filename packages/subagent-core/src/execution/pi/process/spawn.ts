// task pi 子进程唯一 spawn 入口（原 SDK spawnEngineChild，D1：进程内 runner 的 spawn 契约）。
// spawn 契约：detached:false / windowsHide:true / 三 pipe（stdin 恒为 child 自有 pipe——
// 宿主死 → stdin EOF → task pi 自退出）。显式取消走 kill-chain（SIGTERM+SIGKILL 背靠背，无升级窗）。
// env 出站契约（C-proc-09）：env 由调用方组装——唯一组装链是 runner/child-env.ts
// buildChildEnv（经 process/env.ts buildOutboundChildEnv 出站构建器）；本层只透传
// opts.env，不做 env 组装。本文件的 `import { spawn as nodeSpawn }` 别名与
// `import type { buildOutboundChildEnv }`（仅取返回值形状 PiChildEnv，无运行时行为）
// 不构成构建器武装——调用点按间接组装形态登记在 check_spawn_env_boundary.py
// EXEMPT_CALLSITES（组装点指向 child-env.ts）。

import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { killChain, safeKill } from "./kill-chain.ts";
import type { buildOutboundChildEnv } from "./env.ts";

export type PiChildEnv = ReturnType<typeof buildOutboundChildEnv>;


export type SpawnPiChildOptions = {
  command: string;
  args: readonly string[];
  
  env: PiChildEnv;
  cwd?: string;
  
  stdout?: "pipe" | "ignore" | "inherit";
  stderr?: "pipe" | "ignore" | "inherit";
  
  signal?: AbortSignal;
};

const FORBIDDEN_OPTION_KEYS = ["detached", "stdio", "stdin", "windowsHide"] as const;


export function spawn(opts: SpawnPiChildOptions): ChildProcess {
  for (const key of FORBIDDEN_OPTION_KEYS) {
    if (key in opts) {
      throw new Error(
        `spawn: option "${key}" is hardcoded by the pi spawn contract `
          + `(detached:false / windowsHide:true / child stdin is always its own pipe); `
          + `remove it from the call site`,
      );
    }
  }

  const child = nodeSpawn(opts.command, [...opts.args], {
    cwd: opts.cwd,
    env: opts.env,
    detached: false,
    windowsHide: true,
    stdio: ["pipe", opts.stdout ?? "pipe", opts.stderr ?? "pipe"],
  });

  if (opts.signal !== undefined) {
    opts.signal.addEventListener(
      "abort",
      () => {
        
        
        
        safeKill(child, "SIGCONT");
        killChain(child, {
          escalationNote: `pi child (pid ${child.pid ?? "unknown"}) abort`,
        });
      },
      { once: true },
    );
  }
  return child;
}


export function pumpNdjsonLines(
  stream: NodeJS.ReadableStream | null | undefined,
  onLine: (line: string) => void,
): void {
  if (stream === null || stream === undefined) return;
  stream.setEncoding("utf8");
  let buffer = "";
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      onLine(line);
      nl = buffer.indexOf("\n");
    }
  });
}
