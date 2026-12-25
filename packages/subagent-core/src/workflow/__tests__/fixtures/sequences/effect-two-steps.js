/* @pi-meta
name: effect-two-steps
description: settled effect replay plus frontier effect re-dispatch
phases:
  - main
*/
const a = await effect("echo", { step: "a" });
const b = await effect("echo", { step: "b" });
return { a: a.value, b: b.value };
