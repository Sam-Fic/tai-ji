# @zhushanwen/zcode-session-source

## 0.2.18

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.17.0 → @zhushanwen/subagent-engine-sdk@0.18.0)

## 0.2.17

### Patch Changes

- a5be546086: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.16.0 → @zhushanwen/subagent-engine-sdk@0.17.0)

## 0.2.16

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.2.15

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.2.14

### Patch Changes

- 31bf5fee3: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.15.0 → @zhushanwen/subagent-engine-sdk@0.16.0)

## 0.2.13

### Patch Changes

- ff2ac33ae: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.14.1 → @zhushanwen/subagent-engine-sdk@0.15.0)

## 0.2.12

### Patch Changes

- 68771ad47: Comment-only maintenance: update coverage-exempt carrier references. No runtime behavior change.

## 0.2.11

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.13.0 → @zhushanwen/subagent-engine-sdk@0.14.0)

## 0.2.10

### Patch Changes

- d2b945a20: Single-sourced schema-version reading: the SQL and row extraction for reading the latest applied schema version now live in one place shared by the best-effort diagnostic reader and the known-schema gate, and the gate's observed-version reporting is covered by new tests. Behavior equivalent.

## 0.2.9

### Patch Changes

- 701143b67: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.12.0 → @zhushanwen/subagent-engine-sdk@0.12.1)

## 0.2.8

### Patch Changes

- da658a786: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.11.0 → @zhushanwen/subagent-engine-sdk@0.12.0)

## 0.2.7

### Patch Changes

- 0c4bec66e: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.10.0 → @zhushanwen/subagent-engine-sdk@0.10.1)

## 0.2.6

### Patch Changes

- 32854b942: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.9.0 → @zhushanwen/subagent-engine-sdk@0.10.0)

## 0.2.5

### Patch Changes

- 802af968f: Pin the pi peer dependency range to ^1.0.0 (stale pi implementation anchors in comments refreshed to 1.0.0). No behavior change.

## 0.2.4

### Patch Changes

- 492e02447: Remove the test-only countSnapshotDirs helper from the recovery module; snapshot-count assertions now live entirely in the test fixtures, keeping zero-residue checks explicit instead of depending on a production-side counter.

## 0.2.3

### Patch Changes

- 0d36077d4: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.7.1 → @zhushanwen/subagent-engine-sdk@0.8.0)

## 0.2.2

### Patch Changes

- 8aa4b40e8: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.7.0 → @zhushanwen/subagent-engine-sdk@0.7.1)

## 0.2.1

### Patch Changes

- 50f31a73c: chore: refresh dependency range (triggered by @zhushanwen/subagent-engine-sdk@0.6.1 → @zhushanwen/subagent-engine-sdk@0.7.0)

## 0.2.0

### Minor Changes

- 43a50ae2e: New package: the single read-only source for zcode subagent session databases. It ships a runtime-probed sqlite driver (bun:sqlite on bun hosts, node:sqlite on node, both loaded via variable-indirect dynamic import), a four-level CANTOPEN recovery ladder (direct open, immutable escape gated on `-wal` absence, size-capped snapshot fallback with table-set validation, structured unreadable error), transcript row queries over the session/message/part tables, a schema version gate against the known version set, and db path projection helpers derived from the subagent-engine-sdk path constants.
