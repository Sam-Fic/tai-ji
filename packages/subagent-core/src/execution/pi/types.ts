// pi runner 领域类型（原 SDK protocol/contract-types.ts 的领域子集，D4：wire 类型降为内部类型）。
// 纯类型文件：事件词表与载荷 + AgentOutcome + ResumeAnchor。
// EngineCapabilities / ProbeReport / SessionView 协议面 / AgentCallOpts 引擎子集不迁（随协议删除）。

export type AssertMutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : never
  : never;


export interface AgentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  
  cost?: number;
}

export interface AgentUsageTotal extends AgentUsage {
  
  total: number;
  
  cost: number;
}


export interface ToolCallResult {
  content?: unknown[];
  details?: unknown;
}


export interface ToolCall {
  toolName: string;
  args?: unknown;
  result?: ToolCallResult;
  isError?: boolean;
}


export interface InternalToolCall extends ToolCall {
  _status: "running" | "done" | "failed";
  
  startedTs: number;
}


export interface Turn {
  
  text: string;
  
  thinking: string;
  
  toolCalls: InternalToolCall[];
  
  usageDelta?: AgentUsage;
  
  closed: boolean;
  
  closedTs?: number;
}


export type AgentEvent =
  | { type: EventName<"tool_start">; toolName: string; args?: unknown }
  | { type: EventName<"tool_end">; toolName: string; args?: unknown; result?: ToolCallResult; isError?: boolean }
  | { type: EventName<"text_delta">; delta: string }
  | { type: EventName<"thinking_delta">; delta: string }
  | { type: EventName<"turn_end">; summary?: string }
  | { type: EventName<"message_end">; usage?: AgentUsage; error?: string }
  | { type: EventName<"compaction"> }
  | { type: EventName<"activity"> }
  | { type: EventName<"error">; message: string }
  | { type: EventName<"armed">; schemaEnvVar: string; extensionPkg: string }
  | {
      type: EventName<"auto_retry">;
      
      phase: "start" | "end";
      
      attempt: number;
      
      maxAttempts?: number;
      delayMs?: number;
      
      errorMessage?: string;
      
      success?: boolean;
      finalError?: string;
    };


export const AGENT_EVENT_TYPE_NAMES = [
  "tool_start", 
  "tool_end", 
  "text_delta", 
  "thinking_delta", 
  "turn_end", 
  "message_end", 
  "compaction", 
  "activity", 
  "error", 
  "armed", 
  "auto_retry", 
] as const satisfies readonly AgentEvent["type"][];


export type AgentEventTypeName = (typeof AGENT_EVENT_TYPE_NAMES)[number];


type EventName<T extends AgentEventTypeName> = T;


export const _EventVocabSyncLock: AssertMutuallyAssignable<AgentEvent["type"], AgentEventTypeName> = true;


export interface ResumeAnchor {
  
  sessionRef: Record<string, string>;
}


export type FailureCauseClass = "provider" | "harness" | "agent" | "engine" | "user";


export type FailureRetryability = true | false | "conditional";


interface FailureCauseFields {
  retryable: FailureRetryability;
  retryAfterMs?: number;
  raw: string;
}


export type FailureCause =
  | (FailureCauseFields & { class: "provider"; kind: "rate_limited" | "protocol_unsupported" })
  | (FailureCauseFields & {
      class: "harness";
      kind: "turn_budget_exhausted" | "timeout";
      
      budget?: { used: number; limit: number };
    })
  | (FailureCauseFields & { class: "agent"; kind: "no_deliverable" })
  | (FailureCauseFields & { class: "user"; kind: "cancelled" })
  | (FailureCauseFields & { class: "engine"; kind: `engine_${string}` });


export const FAILURE_CAUSE_CLOSED_KINDS = [
  "rate_limited",
  "protocol_unsupported",
  "turn_budget_exhausted",
  "timeout",
  "no_deliverable",
  "cancelled",
] as const satisfies readonly Exclude<FailureCause["kind"], `engine_${string}`>[];


export const FAILURE_CAUSE_KIND_VOCAB_LOCK: AssertMutuallyAssignable<
  Exclude<FailureCause["kind"], `engine_${string}`>,
  (typeof FAILURE_CAUSE_CLOSED_KINDS)[number]
> = true;


export const FAILURE_CAUSE_KINDS_BY_CLASS = {
  provider: ["rate_limited", "protocol_unsupported"],
  harness: ["turn_budget_exhausted", "timeout"],
  agent: ["no_deliverable"],
  user: ["cancelled"],
} as const;


export const FAILURE_CAUSE_KINDS_BY_CLASS_LOCK: AssertMutuallyAssignable<
  {
    provider: (typeof FAILURE_CAUSE_KINDS_BY_CLASS)["provider"][number];
    harness: (typeof FAILURE_CAUSE_KINDS_BY_CLASS)["harness"][number];
    agent: (typeof FAILURE_CAUSE_KINDS_BY_CLASS)["agent"][number];
    user: (typeof FAILURE_CAUSE_KINDS_BY_CLASS)["user"][number];
  },
  {
    provider: Extract<FailureCause, { class: "provider" }>["kind"];
    harness: Extract<FailureCause, { class: "harness" }>["kind"];
    agent: Extract<FailureCause, { class: "agent" }>["kind"];
    user: Extract<FailureCause, { class: "user" }>["kind"];
  }
> = true;


export type AgentFailureKind = "stale_context" | "schema_deterministic" | "unknown";


export interface AgentOutcomeUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}


export interface ToolCallEntry {
  
  name: string;
  
  input: string;
}


export type PiStopReason = "stop" | "error" | "aborted";

export interface AgentOutcome {
  content: string;
  
  failureKind?: AgentFailureKind;
  
  failure?: FailureCause;
  
  parsedOutput?: unknown;
  usage?: AgentOutcomeUsage;
  durationMs?: number;
  
  error?: string;
  
  sessionId?: string;
  sessionFile?: string;
  
  worktreePath?: string;
  toolCalls?: ToolCallEntry[];
  
  exitCode?: number | null;
  
  stderrTeePath?: string;
  
  stopReason?: PiStopReason;
  
  retryAttempts?: number;
  
  promptDisposition?: "handled";
  
  bashPendingTaskIds?: string[];
  
  observations?: string[];
}


export interface ModelRef {
  
  provider: string;
  
  modelId: string;
}


export interface SteerResult {
  delivered: boolean;
  requestId: string;
  reason?: string;
}
