/* @pi-meta
name: spill-chain
description: spill part continuation across resume fixture
phases:
  - main
*/
const a = await agent({ name: "a", prompt: "pa" });
const b = await agent({ name: "b", prompt: "pb" });
return { a: a.value, b: b.value };
