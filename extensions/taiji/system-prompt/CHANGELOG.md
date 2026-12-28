# @zhushanwen/pi-system-prompt

## 1.5.5

### Patch Changes

- 10005e2974: Updates the TaiJi capabilities section of the system prompt to match the new markdown link rendering: cite file line ranges with `#L…` anchors (e.g. `[name](src/index.ts#L24-L30)`), wrap paths containing spaces in angle brackets, and link external pages with standard Markdown links (bare URLs still render as links).

## 1.5.4

### Patch Changes

- 7c92303b1b: Add a sectioned-write convention to the taiji capability section: files larger than ~8 KB must be written in multiple calls (skeleton first, then append per section) instead of one giant write, because a single oversized tool-call argument streams for minutes on slow providers and risks a dropped connection losing the whole response.

## 1.5.3

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0)

## 1.5.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 1.5.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 1.5.0

### Minor Changes

- 31bf5fee3: HTML artifacts are now requested as one self-contained file: the system prompt tells the agent to inline all scripts, styles and images (or encode them as `data:` URIs) in the artifact itself instead of referencing sibling files, so the preview renders identically on every viewing surface.

## 1.4.3

### Patch Changes

- 68771ad47: (no changeset body; patch version bump)

## 1.4.2

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/pi-extension-logger@0.6.2 → @zhushanwen/pi-extension-logger@0.7.0)

## 1.4.1

### Patch Changes

- d2b945a20: Removed stale prompt-assembly remnants and their obsolete tests. No behavior change.

## 1.4.0

### Minor Changes

- 58a70ebc9: Prompt trace artifacts now live under the session store tree at `<dataDir>/ext-sessions/<sessionId>/session-artifacts/` instead of the shared `session-artifacts/` directory, giving every session its own isolated artifacts folder.

## 1.3.2

### Patch Changes

- 32854b942: Align the markdown-sanitize allowlist source-path comment after the file's move from packages/renderer to packages/ui (comment-only change).

## 1.3.1

### Patch Changes

- 802af968f: Pin the pi peer dependency range to ^1.0.0 (smart-context also pins typebox; stale pi implementation anchors in comments refreshed to 1.0.0). No behavior change.

## 1.3.0

### Minor Changes

- 52eb51327: Expands the "TaiJi capabilities" section into a precise rendering contract and injects the per-turn session artifacts directory. The section now carries a positive allowlist (usable inline HTML tag families and presentational attributes) and a negative list (`class`/`style`/`script`/`iframe`/`form`/`svg` are stripped), plus the HTML delivery convention — write large HTML into the session artifacts directory `<dataDir>/artifacts/<sessionId>/` and reference it with an `html-preview` fenced block instead of pasting the full markup — and the preview constraints (sandboxed preview has no network access; scripts, styles and images may be inline or reference local files next to the HTML file, while fonts must be inlined as `data:` URIs — relative-path font files are blocked by the browser's CORS policy for the opaque-origin preview). The artifacts directory absolute path is derived per turn from `ctx.sessionManager.getSessionId()` and the in-package env-based `resolveDataDir()`, and degrades to a "not available this turn" line when the session id is missing. List members are rendered from structured constants so the text stays machine-checkable against the renderer sanitize allowlist.

## 1.2.0

### Minor Changes

- 8285841af: Appends a "TaiJi capabilities" section to the system prompt describing how markdown responses are rendered (HTML allowlist, relative image/link resolution against the session cwd, remote images not rendered). Configurable via the `capability.enabled` setting (defaults to on).

## 1.1.6

### Patch Changes

- a59739edb: test(guard): unify vitest data-dir guard repo-wide via test-guard factory
