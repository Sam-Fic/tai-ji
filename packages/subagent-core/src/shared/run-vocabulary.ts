import type { AgentFailureKind } from "../execution/pi/types.ts";




export const ALL_RUN_OUTCOMES = [
  "done",
  "failed",
  "cancelled",
  "partially_succeeded",
] as const;

export type WorkflowSettlementOutcome = (typeof ALL_RUN_OUTCOMES)[number];

export type RunErrorCode =
  | `engine_${string}`
  | AgentFailureKind
  | "budget_limited"
  | "interrupted_abandoned"
  | "startup-sweep"
  | "idle-evicted"
  | "crashed"
  | "terminated";


export const ALL_SETTLEMENT_REASONS = [
  "completed",
  "failed",
  "cancelled",
  "lost",
  "no_result",
] as const;

export type SettlementReason = (typeof ALL_SETTLEMENT_REASONS)[number];


export type ResolvedSettlementReason = SettlementReason | "unknown";

export const SLUG_MAX_LENGTH = 35;


export const GROUP_MAX_MEMBERS = 20;

