# Round 7 Performance & Architecture Validation

- **Scope**: Uncommitted working tree over `d60f337` (`v0.3.13`), covering Round 7 performance, memory, wakeup, and structural optimizations plus independent Round 7 review fixes. Security-sensitive policy modules (`core/permissionPolicy.js`, `protocol.js`, `zcodeBridge.cjs`) have no functional relaxations.

## Implemented Changes

- **Byte-bounded Session Storage & Combined Logical-Turn Retention** (`core/sessionEngine.js`, `core/sessionStore.js`):
  - Track serialized UTF-8 byte sizes (`jsonlRecordBytes`) for both hot (`messages.jsonl`, 8 MiB default) and archive (`archive.jsonl`, 16 MiB default) storage.
  - Replaced independent hot/archive compaction triggers with `planCombinedTurnRetention`, keeping the newest logical turn intact across `(archive + hot)` or returning an explicit capacity rejection without silently discarding an opening user prompt.
  - Upgraded `appendMessage` retry path so a rejected `appendLine` falls back to atomic `_replaceHotFile` from the captured snapshot instead of duplicating or corrupting trailing lines.
  - Evaluated `_recoveryRequired` only after deduplicating duplicates / rewound entries and checking actual line caps, added `repairRecoveredHistory()`, preflighted `rewindFromUserMessage` / `undoLastRewind` targets, and rolled back modified `archive.jsonl` / `messages.jsonl` on downstream write failures.
- **Coordinator Heap Lifecycle & Ownership** (`core/sessionEngine.js`):
  - Shared frozen normalized record objects across coordinator snapshots while copying only shallow outer arrays; moved `failedWritesMap` to coordinator ownership so concurrent handles cannot erase unresolved write failures.
  - Pinned active async operations (`load`, `flush`, `loadFullLogicalHistory`, writes), evicted released clean coordinators in `evictReleasedCoordinator`, guarded released handles against new mutations/loads, and released legacy import handles in `finally`.
- **Indexed Tool Trace & Lazy Visible Dot Mounting** (`ui/tracePanel.js`, `core/renderScheduler.js`, `extension.js`):
  - Consolidated `TracePanelController` onto `getToolTraceIndex(card)` maps (`byRequestId`, `byToolCallId`, `pending`, `running`), deferring `St.Button` creation until visible render (`updateCardActivity`), bounding collapsed dots cleanly (`partitionToolDotsForLayout`), fixing `updateTraceHint`, and hardening approval/execution state isolation (`alreadyDelivered`, early `tool_execution_end`, `expired` guards).
- **Incremental UTF-8 Display Cap & Parser Reuse** (`core/renderScheduler.js`, `ui/markdownRenderer.js`):
  - Added incremental UTF-8 byte / surrogate boundary tracking (`updateDisplayPreview`), keeping saturated `sourcePreview` stable, updating the byte-size notice independently, and reusing parsed blocks when preview source and `isFinal` are unchanged.
- **Monotonic Phase Watchdog & OpenAI Idle Filtering** (`runtime/processManager.js`, `backends/openaiAdapter.js`):
  - Replaced per-chunk GLib source tear-down/recreation with monotonic deadline updates (`attachTurnWatchdog`), clamping timeout inputs to finite GLib bounds, and restricted OpenAI idle extension to semantic text/reasoning deltas or first `finish_reason` transitions.

## Verification (Outside Sandbox, Current Working Tree)

1. Syntax check across all `.js` / `.cjs` files:
   ```sh
   find . -maxdepth 3 \( -name '*.js' -o -name '*.cjs' \) -not -path './node_modules/*' -print0 | xargs -0 -n1 node --check
   ```
   Result: passed (exit code `0`).
2. GSettings schema validation:
   ```sh
   glib-compile-schemas --strict --dry-run schemas
   ```
   Result: passed (exit code `0`).
3. Headless GJS runtime suites:
   - `gjs -m tests/gjs_markdown_memory.js`: passed
   - `gjs -m tests/gjs_stale_runtime_cleanup.js`: passed
   - `gjs -m tests/gjs_prefs_layout.js`: passed (`GTK/Adw layout passed at 540 px`)
   - `gjs -m tests/gjs_smoke.js`: passed (`Soup HTTP/SSE + ZCode Bridge + Codex CLI + Gio SessionStore`)
4. Full Node test suite:
   ```sh
   npm test
   ```
   Result: passed (`258/258` passed, `0` failed, `0` skipped; includes `tests/round7_perf_and_arch.test.js`).
5. Local deployment (`./install.sh`): updated `/home/lbg2002/.local/share/gnome-shell/extensions/quick-chat@lbg2002.github.io`.

## Pending Desktop Verification

- Live GNOME Shell 50 / Wayland visual layout rendering, compositor frame timings, RSS memory profile, and real desktop idle wakeup measurements require logging out and back in under Wayland.
