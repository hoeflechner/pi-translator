STATE: running
HEARTBEAT: 2026-12-11T17:05Z — Phase B: timeoutMs + aborted proven on the wire (aborted found and fixed a real defect); wrong-language and quote-rule checks next.

# HANDOFF-RESULT — pi-translator / translator-hardening soak (worker: siemens, 2026-12-11)

## Result

### Phase A — suites green on this box
- `pi-translator.test.ts`: **33 tests passed** (unmodified code path).
- `pi-translator.form.test.ts`: was FAILING here at the rev assertion (`rev=null` —
  worktree `.git` is a file → ENOTDIR). Fixed via `readRevision` (commit `9eb00d0`):
  now **14 tests passed** (13 existing + 1 new pure worktree-layout test).
- `scripts/audit-gate.test.mjs`: **all assertions passed**.
- `scripts/sim-translator-calls.mjs`, per call, both arms (endpoint live):
  - gemma-4-26b-a4b-it: [1] translate 963 ms stop=stop PASS; [2] formulate 1671 ms
    German first-line PASS; [3] CONTROL reasoning=high 26054 ms with 9522 chars thinking,
    still answered inside ceiling. **ALL PASS (0 fails)**.
  - qwen3.8-flash-next: [1] first attempt 400 "Unexpected reasoning effort minimal"
    → sim probe (mirrors extension) retried without level → 517 ms answered;
    [2] formulate 914 ms PASS; [3] CONTROL reasoning=high also 400 ("high" unsupported too)
    → probe recovered 527 ms. **ALL PASS (0 fails)**, 2 probe recoveries printed.
    Endpoint supports only xhigh (default), medium, low.

### Phase B — wire checks
- **timeoutMs — PROVEN.** `ab-proxy.mjs` gained `PT_STALL_MS` (accept-then-stall for the
  translate-direction call; commit `0ca2126`). Stalled the summary-direction call (rpc
  `compact` on a German conversation, then a prompt to trigger transformContext):
  - audit row: `dir:summary verdict:error reason:timeout ms=25003` (twice, identical);
  - proxy row: `STALL stalled status=client-abandoned ms=25000` — the proxy never
    forwarded, the client abandoned at exactly the ceiling;
  - the turn still delivered: the following formulate row shipped `verdict:text` (711 ms).
  - Code-level corroboration that it is *pi-ai's* ceiling too: `opts.timeoutMs` is mapped
    to the HTTP client timeout in pi-ai `dist/api/openai-completions.js:133`.
- **aborted — REPRODUCED FOR REAL, and it caught a defect.** Driving rpc `abort` with a
  probe extension showed pi fires `message_end` for the aborted assistant message with
  `stopReason:aborted` and **ctx.signal already ABORTED**. `addEventListener("abort")` on a
  fired signal never fires → the relay never armed → the extension formulated the
  truncated draft anyway: **before: 5/5 aborted turns produced verdict text/reject rows at
  1628–5564 ms and the truncated answer shipped translated**. Fix (commit `f5e94d4`):
  refuse the call when `ctx.signal?.aborted`, mirroring pi-ai's own refusal. **After: 5/5
  rows `verdict:error reason:aborted` at 0–1 ms, nothing delivered by the extension**
  (pi keeps its own partial worker text in the transcript — that is pi's abort behaviour,
  the extension no longer touches it). Unit test added (pre-aborted signal → no model
  call at all); form suite 14 → 15, all pass.
- **wrong-language** — pending
- **quote rule** — pending

### Phase C — pending

## Commits
- `9eb00d0` readRevision follows gitdir:/commondir — proves: form suite 13→14 green in a worktree (rev was null before).
- `6ae3aa6` sim-harness resolves pi-ai via global npm install (cherry-pick of `db0f36f`) — proves: sim imports compat.js on this box.
- `5667204` sim mirrors the extension's reasoning probe — proves: qwen sim run ALL PASS with printed probe recoveries after the measured 400.
- `0ca2126` ab-proxy PT_STALL_MS accept-then-stall mode — proves: translate-direction call died at ms=25003 verdict:error reason:timeout, proxy saw client-abandoned at 25000 ms, turn still delivered.
- `f5e94d4` refuse calls on an already-aborted ctx.signal — proves: before 5/5 aborted turns shipped translations (1628–5564 ms); after 5/5 rows error/aborted at 0–1 ms; form suite 15/15.

## Recommendation
(pending)

## Assumptions
- Preflight leftovers (`preflight/`, `preflight-case.json`) were **not present** in the
  worktree when I started (working tree clean at `e03be8b`) — nothing to delete, taken as
  already cleaned by the sender.
- The new `readRevision` pure test raised the form suite count 13→14; the handoff's
  "expect 13 passed" referred to the pre-existing 13, all of which now pass.
- The sim's CONTROL case ([3], leaked `reasoning: high`) is now also probe-recovered on
  qwen; the printed probe line makes this visible rather than silently passing.

## Not done
(none yet)
