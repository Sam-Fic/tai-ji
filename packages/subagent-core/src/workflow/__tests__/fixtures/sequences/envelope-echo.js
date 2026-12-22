/* @pi-meta
name: envelope-echo
description: surfaces the step envelope error code fixture
phases:
  - main
*/
const a = await agent({ name: "a", prompt: "pa" });
return a.ok ? a.value : a.error.code;
