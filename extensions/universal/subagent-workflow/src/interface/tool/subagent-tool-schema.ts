

import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import { MODEL_TIER_USAGE_HINT } from "@zhushanwen/extension-protocol/model-tiers";
import { THINKING_ORDER } from "@zhushanwen/subagent-core";

import { SLUG_MAX_LENGTH } from "@zhushanwen/subagent-core";

export { SLUG_MAX_LENGTH };



export const SubagentStartParams = Type.Object({
  task: Type.String({
    description: "The task to execute. Throws if missing or whitespace-only.",
  }),
  slug: Type.String({
    description:
      "Short label (≤35 chars), e.g. 'fix-login'. " +
      "Shown in TUI to distinguish concurrent subagents.",
    maxLength: SLUG_MAX_LENGTH,
  }),
  agent: Type.Optional(Type.String({
    description: 'Agent ref: absolute path to an agent .md file — usually a <location> from <available_subagents>, but ANY absolute .md path works. Relative paths and bare names are rejected. Omit for the default general-purpose agent.',
  })),
  model: Type.Optional(Type.String({
    
    
    
    
    description: 'Model override in "provider/modelId" format. For concrete provider/modelId refs: CASE-SENSITIVE — must equal a registry entry exactly; mismatches are rejected with "Did you mean" suggestions (retry with the exact string). A bare id (no "/") is first looked up as a tier id (see the tier sentence below); if it matches no session tier it falls through to the exact-match checks above. Resolution order (top wins): this param > agent .md frontmatter > the main agent\'s current model. A missing or unauthorized explicit model THROWS — no silent fallback. Omit to inherit. ' + MODEL_TIER_USAGE_HINT,
  })),
  thinkingLevel: Type.Optional(StringEnum(THINKING_ORDER, {
    description: "Thinking depth (THINKING_ORDER SSOT, includes 'max'). Requires a model — pass model too (an agent .md frontmatter model also counts); thinking alone is rejected. With a model: that level, or that model's highest available level when the level is not supported. Omit with no model at all: inherits the main agent's current model and thinking level.",
  })),
  skillPath: Type.Optional(Type.String({
    description:
      "Absolute path to a skill directory, injected via --skill. Must be absolute; '..' segments rejected.",
    pattern: "^/",
  })),
  appendSystemPrompt: Type.Optional(Type.Array(Type.String())),
  schema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  maxTurns: Type.Optional(Type.Number({
    description: "Turn limit: SIGTERM after maxTurns turn_end events + graceTurns slack (no graceful wrap-up). 0/omitted = unlimited.",
  })),
  graceTurns: Type.Optional(Type.Number({
    description: "Extra turns after maxTurns before SIGTERM (default 2). Only with maxTurns.",
  })),
  fork: Type.Optional(Type.Boolean({
    description: "Fork mode: inherit the parent's conversation via --fork (the subagent sees prior turns). Still a separate process — context inheritance, not process sharing; independent of worktree. Only for tasks that genuinely extend prior turns; keep false by default (fork drags in unrelated parent context).",
  })),
  worktree: Type.Optional(Type.Boolean({
    description: "Worktree isolation: run in a dedicated git worktree (file-system isolation — prevents write conflicts). Independent of fork. For parallel multi-agent writes; false for single-agent or read-only tasks.",
  })),
  
  
  
  
  group: Type.Optional(Type.String({
    description:
      "Group label (<=35 chars, [A-Za-z0-9._-]) — appends this member to that group; the group is created on first use. When ALL members of the group are settled, their results are merged into one artifact file and a single group notification arrives (with the file path and a per-member index). Adding another member or messaging a member produces the next delivery. Use the SAME group value across subagent_start calls to batch related members; omit to dispatch without a group (legacy behavior).",
    maxLength: SLUG_MAX_LENGTH,
    pattern: "^[A-Za-z0-9._-]+$",
  })),
  cwd: Type.Optional(Type.String({
    description: "Working directory override. Absolute path only (no '~', no '..'). Defaults to the parent session's cwd.",
    pattern: "^/",
  })),
  
  
});



export const SubagentManageParams = Type.Object({
  action: StringEnum(["list", "cancel", "close"], {
    description: "Operation: 'list' shows subagents, 'cancel' stops a background one, 'close' archives (recoverable).",
  }),
  
  listParam: Type.Optional(Type.Object({
    includeFinished: Type.Optional(Type.Boolean({
      description: "Include finished (done/failed/cancelled) subagents. Default false (running only).",
    })),
    includeWorkflow: Type.Optional(Type.Boolean({
      description:
        "Include workflow-dispatched subagents. Default false; pair with includeFinished:true for finished ones.",
    })),
    
    
    
    
    groupId: Type.Optional(Type.String({
      description:
        "Filter by group label (the 'group' param of subagent_start; <=35 chars, [A-Za-z0-9._-]). Returns only members of that group.",
      maxLength: SLUG_MAX_LENGTH,
      pattern: "^[A-Za-z0-9._-]+$",
    })),
    limit: Type.Optional(Type.Number({
      description: "Max items to return. Default 20, clamped to [1, 100].",
    })),
  })),
  
  cancelParam: Type.Optional(Type.Object({
    subagentId: Type.String({
      description: "REQUIRED for action:'cancel'. The subagentId to cancel. Only background subagents are cancellable.",
    }),
  })),
  
  
  
  
  closeParam: Type.Optional(Type.Object({
    subagentId: Type.String({
      description: "REQUIRED for action:'close'. The subagentId to close (running or idle). Archives the subagent: hidden from list, recoverable, not terminal.",
    }),
    force: Type.Optional(Type.Boolean({
      description:
        "true = abort the in-flight execution, then archive (work lost; unsettled deliveries are NOT cancelled — the reply carries pending:N). " +
        "false (default) = archive only when idle; if an execution is in flight the call is rejected with {closed:false, running:true, hint} and nothing changes (retry after it settles, or pass force:true).",
    })),
  })),
});



export const SubagentMessageParams = Type.Object({
  action: StringEnum(["message", "fork-from"], {
    description: "Operation: 'message' sends a follow-up to a subagent, 'fork-from' spawns a new subagent from older history (restart recovery).",
  }),
  
  
  
  
  
  
  
  
  
  messageParam: Type.Optional(Type.Object({
    subagentId: Type.String({
      
      
      description:
        "REQUIRED for action:'message'. The subagentId to message — any subagent in this session tree, running or idle. " +
        "An idle subagent revives on the same id and starts a new round; if it is running an execution, the message is " +
        "accepted and queued — delivered as a steer into the running execution (same as typing into the composer and " +
        "sending). Delivery is durable: do NOT resend the same message after an accepted receipt.",
    }),
    text: Type.String({
      description: "REQUIRED for action:'message'. The message to send. Whitespace-only throws.",
    }),
    interrupt: Type.Optional(Type.Boolean({
      
      
      
      description:
        "Deprecated, no effect — kept only so legacy calls pass schema validation. " +
        "Interrupt/revive semantics live on subagentId above.",
    })),
  })),
  
  
  
  
  
  forkFromParam: Type.Optional(Type.Object({
    sourceSubagentId: Type.String({
      description: "REQUIRED for action:'fork-from'. The OLD subagentId whose history the new subagent inherits. Works for any idle subagent (disconnected, finished, or closed).",
    }),
    prompt: Type.Optional(Type.String({
      description: "Continuation instruction. Omitted = standard handover frame (reconstruct done/remaining, continue). Whitespace-only treated as omitted.",
    })),
  })),
});


export const SubagentSetModelParams = Type.Object({
  subagentId: Type.String({
    description:
      "Target subagent id (from subagent_start / subagent_manage list). " +
      "Required. For workflow runs use workflow_control setModel instead.",
  }),
  model: Type.String({
    description:
      'Model in "provider/modelId" format. For concrete refs: CASE-SENSITIVE, must equal a registry entry exactly — ' +
      'an unknown model fails before anything changes. A bare id (no "/") is first looked up as a tier id (see the tier sentence below); if it matches no session tier it falls through to the exact-match check. This parameter is REQUIRED: a thinking level ' +
      'alone has no model to belong to. ' + MODEL_TIER_USAGE_HINT,
  }),
  thinkingLevel: Type.Optional(StringEnum(THINKING_ORDER, {
    description:
      "Thinking depth. Omit for the model's highest available level; a level the model does not " +
      "support also falls back to its highest available level.",
  })),
});
