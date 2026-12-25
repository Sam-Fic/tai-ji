/* @pi-meta
name: effect-matrix
description: effect success failure unknown and ordinal preservation
phases:
  - main
*/
const ok = await effect("echo", { v: 1 });
const fail = await effect("denied", { v: 2 });
const unknown = await effect("missing", { v: 3 });
const after = await effect("echo", { v: 4 });
return {
  ok: ok.ok ? ok.value : null,
  fail: fail.ok ? null : fail.error.code,
  unknown: unknown.ok ? null : unknown.error.code,
  after: after.ok ? after.value : null,
};
