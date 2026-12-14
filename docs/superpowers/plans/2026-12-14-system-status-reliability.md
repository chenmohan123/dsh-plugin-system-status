# System Status Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Fix history retention and performance, live status, and data correctness on DSH `0.3.0-rc.1`.

**Architecture:** Preserve the Host JSONL store, `webServer` HTTP handlers and Client slots. Aggregate history incrementally, isolate the Client request lifecycles, and bind Host acquisition and cleanup to the plugin effect.

**Tech Stack:** ESM Node built-ins, plain dynamic Client JavaScript, host-provided React, SSE, JSONL, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-14-system-status-reliability-design.md`

## Global Constraints

- Maintain zero runtime dependencies, 3-second sampling, 7×24-hour retention, and the `1h`, `6h`, `24h`, `7d` windows. Keep existing JSONL readable without migration.
- Preserve `/dsh-system-status/stream`, `/dsh-system-status/history`, existing payload fields, authenticated route access, slot IDs, and percent and temperature chart scales.
- Target the DSH Host's CPU, memory, disks, and NVIDIA GPU. Keep diagnostics free of credentials and machine names. Work on the local branch with isolated test data.

## Review Focus

- A still-in-range row near the daily cutoff, including a prior-day row in a legacy next-day file.
- A connected SSE transport that stays quiet or replays an old sample.
- A cancelled 7-day query whose delayed response arrives after a switch to 1 hour.
- Partial startup and a socket that accepts headers but stops draining SSE.
- A disk probe that outlasts a tick and an incomplete GPU line from a previous process.

### Task 1: History retention and query work

**Files:** `host/history.js`, `test/history.test.js`.

**Interfaces:** Preserve the existing `createHistoryStore(options)` API. Expose `read(range = '1h', { signal } = {})`. Preserve legacy `aggregate`/`downsample` test exports. Each `read` point carries existing metric fields plus `firstSampleAt`, `lastSampleAt`, with `t` at `lastSampleAt`. Add top-level `lastSampleAt` (epoch milliseconds or `null`). Continue returning `from`, `until`, `bucketMs`, `disabled`, `reason`, `lastWriteAt`. Optional missing GPU metrics are nullable.

- [ ] Add failing tests for cutoff-day preservation, periodic pruning under a controlled clock, split midnight writes, legacy misplaced rows, malformed optional data, pre-aborted reads and in-flight append waiting on close. Assert query results never leave the requested window and a full set never yields more than 300 points.
- [ ] Run `node --test test/history.test.js`, verify failures describe the missing behavior.
- [ ] Implement local-calendar file boundaries and per-day write batches, serialized periodic prune, and idempotent close that waits for queued work. Filter date files with DST-safe local end times. Read bounded chunks, validate line shape and filter time before incrementally accumulating buckets keyed from `from`, clamping the inclusive end to the last bucket. Handle legacy next-day writes and distinguish partial read failures from an empty directory. Share the existing aggregate rules, using nullable GPU fields and valid-point coverage. Yield between chunk reads and honor cancellation.
- [ ] Re-run focused tests, then `node --test`. Commit the history change.

### Task 2: Live status and shared SSE subscription

**Files:** `client.js`, `test/client-live.test.js`, optional small `test` helper shared by client logic tests.

**Interfaces:** The client keeps a single dependency-free browser artifact. Put testable live state in `createLiveFeed` inside the dynamic module; it returns `getSnapshot`, `subscribe(listener)` and `dispose`. Use real controller code in tests by loading the artifact's registered factory and retrieving its helper API. Tests supply an external EventSource and deterministic timer adapter. No component or DOM emulation is needed for controller tests.

- [ ] Add failing tests for quiet HTTP open, valid first frame, non-JSON/invalid/duplicate frames, silent stale connection, retry delay growth and reset, two subscribers sharing one source, and cancellation on last unsubscribe. Verify requests resolve relative to the page path for `/` and `/ui/`.
- [ ] Run `node --test test/client-live.test.js`, confirm the missing behavior.
- [ ] Publish `live` only after a valid new sample. Use an 8-second deadline from connect or latest accepted frame and a 1–30 second cap sequence with jitter. Preserve and visibly date stale readings. Use page-relative URLs for both endpoints and `useSyncExternalStore` to connect the controller to the real component.
- [ ] Re-run focused tests, `node --check client.js` and `node --test`. Commit the live change.

### Task 3: History panel and chart labels

**Files:** `client.js`, `test/client-history.test.js` and any existing shared Client test helper.

**Interfaces:** Consume Task 1's timestamps, with a fallback for a payload from an older Host. Consume Task 2's loaded factory test entry point and relative history URL. `createHistoryReader` exposes observable state and a range switch, refresh and dispose. Range and refresh calls can pass an injected fetch adapter in tests.

- [ ] Add failing tests for old response after a switch, coalesced same-range refresh, failed refresh retaining previous data, navigation timeout and abort. Add pure chart tests for plot padding, empty-bucket gaps, real first/last sample timestamps, and multi-day labels.
- [ ] Run `node --test test/client-history.test.js`, verify the tests detect the behavior gaps.
- [ ] Track selected range and successful payload separately. Abort on range change/leave and bound the read to 15 seconds. Distinguish initial load from refresh. Use the same x transform to draw and pick, show dates for 24h/7d, show actual latest timestamp, and suppress a tooltip in missing data. Support keyboard arrows and pointer/touch chart reading.
- [ ] Re-run focused tests, `node --check client.js` and `node --test`. Commit the history panel change.

### Task 4: Host lifecycle, slow stream, and sampling edges

**Files:** `index.js`, `host/routes.js`, `host/sampler.js`, `host/gpu.js`, targeted Host tests.

**Interfaces:** Keep `registerRoutes(webServer, { sampler, history })` and the sampler/GPU public functions. Pass an abort signal through to Task 1's history read; use the provided Peer signal and HTTP response lifetime to release resources. The live JSON still has `t`, `cpu`, `mem`, `gpu`, `disks` fields and may include server emission time.

- [ ] Add failing tests for partial registration rollback, Peer/response cleanup, slow write boundedness, fixed-volume filtering, late disk results, counter resets, stable GPU selection across differently ordered rows, missing VRAM and process-restart partial buffers.
- [ ] Run focused contract tests and confirm the expected failures, including a real local HTTP stream test where possible.
- [ ] Acquire and unwind within one effect. Keep the route admission policy explicit; use `res.close` and peer cancellation. Pause writes when `write()` returns false, keep at most one latest frame pending per client, and close persistently blocked streams. Decouple disk probe from the tick and keep the cache scoped to an active sampler generation. Filter Windows drives by OS type and handle GPU fields and restart independently.
- [ ] Re-run focused tests and `node --test`. Commit the Host change.

### Task 5: Packaging, integration, and documentation

**Files:** `README.md`, `docs/DETAIL.md`, relevant locale metadata, `package.json` if verified release metadata is supported.

- [ ] Document actual display scope, persistent storage, Host machine scope, current authentication and hardware limitations.
- [ ] Run `node --check` on the distributed scripts, `node --test` on Node 26 and the shipped Electron Node 24 runtime, and `npm pack --dry-run --ignore-scripts --offline --json`.
- [ ] Measure the same history workload against baseline and updated implementations with writes blocked. Repeat DSH host/slot inspection, use an isolated authenticated integration test if available, and exercise the update in the existing UI if the target worktree is loaded and the authorized desktop is accessible. Record exact coverage before modifying any compatibility requirement.
- [ ] Review the full change. Keep the local worktree ready for integration and summarize verification limits.
