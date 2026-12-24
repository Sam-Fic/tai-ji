/* @pi-meta
name: agent-concurrent
description: concurrent agent steps with settle-order logs plus frontier step
phases:
  - main
*/
const a = agent({ name: "a", prompt: "pa" });
const b = agent({ name: "b", prompt: "pb" });
a.then((r) => log("a-done", r.ok));
b.then((r) => log("b-done", r.ok));
const [ra, rb] = await Promise.all([a, b]);
const c = await agent({ name: "c", prompt: "pc" });
return { a: ra.value, b: rb.value, c: c.value };
