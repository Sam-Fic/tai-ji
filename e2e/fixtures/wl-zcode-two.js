// wl-zcode-two.js — zcode shared-service 回归验收模板（batch-zcode-shared-lifecycle.spec.ts A4/A7 配套 fixture）
//
// 新沙箱契约：agent() 只收 AgentStepOpts（name/prompt/agent/schema/model 等，无 engine 字段），
// 返回恒信封 StepOutcomeEnvelope（{ok:true,value} / {ok:false,...}）。zcode 引擎选择走
// AgentStepOpts.agent 指向的 agent .md frontmatter `engine: zcode`（三层路由第 2 层）：
// 本脚本用 fs.writeFile effect 在系统临时目录写一份带 engine: zcode 的 agent 定义并传其绝对路径。
//
// 两条不同名 agent()（name 不同 → description/成员复用键不同，各跑一段 bash sleep）：shared-service
// 形态下两任务应共用同一常驻 app-server 进程（懒加载单例），任务间进程不退；
// 顺序 await 保证剧本可在「r1 在途 / r2 在途」两个时点分别采样进程 pid 做同 pid 断言。

/* @pi-meta
name: wl-zcode-two
description: 验收模板：zcode 引擎两条 agent() 顺序执行，验证 shared-service 单例进程跨任务恒定
when: 仅 e2e zcode 形态回归验收（batch-zcode-shared-lifecycle spec）使用
notFor: 生产编排
phases: ["zc"]
parameters:
  type: object
  properties:
    firstTask: { type: string }
    secondTask: { type: string }
  required: [firstTask, secondTask]
*/

const agentDir = path.join(os.tmpdir(), "taiji-wl-zcode-two", String(($CTX && $CTX.runId) || "run"));
const agentFile = path.join(agentDir, "zcode-worker.md");
const writeResult = await effect("fs.writeFile", {
  path: agentFile,
  content: [
    "---",
    "name: wl-zcode-two-runner",
    "description: e2e zcode shared-service runner（frontmatter engine 路由）",
    "engine: zcode",
    "---",
    "You are an e2e workflow worker. Run the bash command requested by the user, wait for it to finish, then follow the output instruction.",
    "",
  ].join("\n"),
});
if (!writeResult || !writeResult.ok) {
  throw new Error("wl-zcode-two: failed to write temporary agent .md with engine: zcode via fs.writeFile effect");
}
const agentRef = writeResult.value && typeof writeResult.value.path === "string" ? writeResult.value.path : agentFile;

phase("zc");

const mk = (prompt, name) => agent({
  name,
  prompt,
  agent: agentRef,
  schema: {
    type: "object",
    properties: { summary: { type: "string", description: "结果摘要" } },
    required: ["summary"],
  },
});

const r1 = await mk($ARGS.firstTask, "zc-worker-1");
const r2 = await mk($ARGS.secondTask, "zc-worker-2");

return {
  r1Failed: !(r1 && r1.ok === true),
  r1Value: r1 && r1.ok === true ? r1.value : null,
  r2Failed: !(r2 && r2.ok === true),
  r2Value: r2 && r2.ok === true ? r2.value : null,
};
