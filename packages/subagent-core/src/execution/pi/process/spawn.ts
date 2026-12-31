// task pi 子进程唯一 spawn 入口（原 SDK spawnEngineChild，D1：进程内 runner 的 spawn 契约）。
// spawn 契约：detached:false / windowsHide:true / 三 pipe（stdin 恒为 child 自有 pipe——
// 宿主死 → stdin EOF → task pi 自退出）。显式取消走 kill-chain（SIGTERM+SIGKILL 背靠背，无升级窗）。

import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { getLogger } from "../../../core/logger.ts";
import { killChain, safeKill } from "./kill-chain.ts";
import type { buildOutboundChildEnv } from "./env.ts";

const logger = getLogger("pi/spawn");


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
