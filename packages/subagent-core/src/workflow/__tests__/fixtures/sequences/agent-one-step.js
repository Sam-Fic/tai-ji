/* @pi-meta
name: agent-one-step
description: one agent step fixture
phases:
  - main
*/
const a = await agent({ name: "only", prompt: "single" });
return a.value;
