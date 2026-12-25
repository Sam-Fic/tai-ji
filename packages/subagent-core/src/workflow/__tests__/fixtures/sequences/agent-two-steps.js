/* @pi-meta
name: agent-two-steps
description: two sequential agent steps fixture
phases:
  - main
*/
const a = await agent({ name: "first", prompt: "one" });
const b = await agent({ name: "second", prompt: "two" });
return { a: a.value, b: b.value };
