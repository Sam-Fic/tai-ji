

import type {
  AgentFailureKind,
  AgentOutcomeUsage as AgentUsage,
  FailureCause,
  PiStopReason,
  ToolCallEntry,
} from "../execution/pi/types.ts";
import type { WorktreeHandle } from "../execution/assembly/types.ts";
import type { AgentEvent } from "./agent-event.ts";
import type { AgentStreamSink } from "./agent-stream.ts";







export interface AgentCallOpts { // oe-exempt:20261023:framework:调用契约接口（自 orchestration/models 搬迁，单实现常态）
 
  prompt: string;
 
  schema?: Record<string, unknown>;
 
  model?: string;
 
  thinkingLevel?: string;
 
  scene?: string;
 
  timeoutMs?: number;
 
  maxTurns?: number;
 
  graceTurns?: number;
 
  skill?: string;
 
  skillPath?: string;
 
  description?: string;
 
  agent?: string;
 
  appendSystemPrompt?: string[];
 
  cwd?: string;
  
  fork?: boolean;
  
  forkSource?: string;
  
  worktree?: boolean | WorktreeHandle;
  
  returnMeta?: boolean;
}


export type {
  AgentFailureKind,
  AgentOutcomeUsage as AgentUsage,
  ToolCallEntry,
} from "../execution/pi/types.ts";


export interface AgentResult { // oe-exempt:20261023:framework:执行结果载荷契约接口（自 orchestration/models 搬迁，单实现常态）
  content: string;
 
  failureKind?: AgentFailureKind;
 
  failure?: FailureCause;
 
  parsedOutput?: unknown;
 
  usage?: AgentUsage;
  durationMs?: number;
 
  error?: string;
 
  stderrTeePath?: string;
 
  stopReason?: PiStopReason;
 
  retryAttempts?: number;
 
  promptDisposition?: "started" | "queued" | "handled";
 
  sessionId?: string;
 
  sessionFile?: string;
 
  subagentId?: string;
 
  worktreePath?: string;
 
  toolCalls?: ToolCallEntry[];
}


export interface AgentRunner { // oe-exempt:20261023:framework:Agent 执行 port 接口（自 models/ports 搬迁，单实现常态）
  run(opts: AgentCallOpts, signal: AbortSignal, onEvent?: (event: AgentEvent) => void, stream?: AgentStreamSink): Promise<AgentResult>;
}


export interface ExecutionTraceNode { // oe-exempt:20261023:framework:追踪节点载荷契约接口（自 orchestration/models 搬迁，单实现常态）
  stepIndex: number;
  agent: string;
  task: string;
  model: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
 
  phase?: string;
  startedAt?: string;
  completedAt?: string;
  result?: AgentResult;
  error?: string;
 
  sessionId?: string;
 
  sessionFile?: string;
}


export interface TracePatch { // oe-exempt:20261023:framework:追踪增量载荷契约接口（自 orchestration/models 搬迁，单实现常态）
  status?: "pending" | "running" | "completed" | "failed" | "cancelled";
  result?: AgentResult;
  error?: string;
  completedAt?: string;
  sessionId?: string;
  sessionFile?: string;
}


export interface WorkerLogEntry { // oe-exempt:20261023:framework:worker 日志载荷契约接口（自 orchestration/models 搬迁，单实现常态）
  level: "log" | "warn" | "error" | "info";
  message: string;
}
