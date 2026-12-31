
export type ResourceKind = "workflow" | "agent";


export interface ResourceMetaBase {
  kind: ResourceKind;
  
  name: string;
  description: string;
  
  when?: string;
  
  notFor?: string;
}


export interface WorkflowMeta extends ResourceMetaBase {
  kind: "workflow";
  phases: (string | { title: string; detail?: string })[];
  
  parameters?: Record<string, unknown>;
  
  usage?: string;
}


export interface RoutingExample {
  match: string;
  action: string;
  
  positive: boolean;
}


export interface AgentMeta extends ResourceMetaBase {
  kind: "agent";
  examples?: RoutingExample[];
  
  tools?: string[];
  model?: string;
  maxTurns?: number;
  
  disallowedTools?: string[];
  
  skills?: string[];
}


export type ResourceMeta = WorkflowMeta | AgentMeta;
