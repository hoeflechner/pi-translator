# 06 — v3: what shipped, and the decisions behind it

**STATUS 2026-11-17: F3 and F4 IMPLEMENTED — this is the current design. No
pre-start call and no delivery gate remain: every answer goes through one
always-on formulation call. F1 as a gate design is dead and F2's repair
semantics were absorbed into that call; their sections stay below as the
reasoning, marked as such.**

## 2026-11-17 — the mandate got shorter, and it repeats

Measured: the `pi_translator` system section arrives (verified in a live
system prompt) yet 97 of 100 drafts are German in long all-German sessions —
the static block loses to local context. Two changes (owner decision):

- `workingGuideline()` is now three imperatives: respond in the working
  language (thinking and answers alike), the translation layer owns the final
  message, original language only in quotes and text/code blocks. The
  defensive clauses ("no matter what …", "if you catch yourself …") are gone.
- `withReminder()`: the `context` handler appends one user message —
  `Answer in English.` — at the **tail, but only when the tail is a user
  message** (gated on `enabled`): once at the start of a turn. Context-only:
  pi hands the handler a clone per request, nothing is persisted, and the
  previous call's full context stays the cache-matching prefix. The initial
  per-call placement was rolled back the same day on owner evidence: seen
  after every tool result the model read it as user insistence ("the user
  keeps saying 'Answer in English'") and began smuggling whole answers into
  fenced code blocks — the layer's own code-block pass-through became the
  escape hatch. Mid-loop calls (toolResult/assistant tails) and
  machine-triggered turns (custom tails) get no reminder.

Falsification: audit rows carry `rev`; compare the German share of `in`
(previously 97/100) across the `e77e806` → reminder rev boundary.

## F4 — the gate died with the thing it gated (owner decisions, same day)

Owner decisions, both explicit:

- **The detect call is deleted.** It existed only to decide whether the reply
  needed translating. Once every answer is formulated it decided nothing, and
  it cost 5.0 s before the agent started (review run 2 predicted ≥4.5 s from
  the §8 baseline before it was measured — the endpoint's reasoning tokens
  dominate, not output size).
- **Same-language answers are formulated too**, English included. So the reply
  call always runs, and `NONE` from it now means *"the polisher did nothing"* —
  a failure, not a pass-through: `rejectNone` is on, and a normalised-equality
  **noop** check logs `verdict:"noop"` and delivers the draft rather than
  pretending it was formulated (R7 M2 measures exactly this population).

What one prompt now does (`buildFormulatePrompt`): translate if the draft is in
the wrong language, re-derive it cleanly if it is not; **add nothing that is
not in the DRAFT**; answer with the language name on the first line. The header
is parsed by `splitLanguageHeader` and **stripped before the guards and before
delivery** (R2 — a name line reaching the reader or the model is the
invisible failure). A model that omits the header keeps its whole answer.

Deleted with it: `buildDetectPrompt`, `detectLanguage`, `nextUserLang`,
`STICKY_WORD_FLOOR`, `buildSystemPrompt`, the `userLang` message stamp, the
`session_start` restore walk, and both delivery gates. `parseLanguageName`
survives as the header parser; `piTranslator.userLang` is gone.

Guards in formulate mode: `skipDiffers`, ceiling **4×**, floor 0.4×, masking
and `scriptGuardOk` untouched. Audit rows gain what the falsification gate
needs and nothing else writes: `mode:"formulate"`, `lang`, `ratio`,
`inherited_cjk`.

**Review findings this moots, and why** — recorded so nobody re-litigates them
against the new shape: **R1** (both gates must migrate together) — there are no
gates; `ask_user` forms always attempt and their own `NONE` contract handles
same-language. **R2** (which call carries the header, and the `modelText`
strip) — the header rides the single outbound call, and `modelText` no longer
exists. **R3** (a script check cannot separate German from English, so polish
would never fire) — nothing has to fire; it always runs. **R5** (the reload
walk must read the durable branch) — no state to reload; the only surviving
memory is `lastLang`, a per-process fallback for machine-triggered turns that
carry no question, where guessing would be the older bug. Still live from that
review: **R4** (log every decision — implemented), **R6** (no-comments clause
and a defined noop — implemented).

**Deleted 2026-12-11: the `ask_user` question-form path** — `translateUiForm`, the
batch prompt/parse pair (`buildBatchTranslatePrompt` / `parseBatchReply`),
`collectUiStrings` / `applyUiStrings`, the `toolArgs` metadata and its restore, and
the dead `userLang` field next to it. Nothing registers a tool called `ask_user`: not
pi 1.5.2, not 1.8.0 (`grep -rl ask_user …/pi-coding-agent/dist` → no hit), not any
package installed here. The code translated a form no session ever produced, and its
tests exercised the extension's handling of a message pi never sends. R1 above is left
as written — it records a decision, it does not describe the code.

**R7 — the gate is now a script, not a wish.** `scripts/audit-gate.mjs
[logfile] [--since <date>] [--working <name>]` prints M1–M8 per worker label and exits 1 on any
FALSIFIED; `scripts/audit-gate.test.mjs` pins them against a fixture with
hand-computed values. R7 defined the population as `dir:"polish"`; F4 has one
call per answer, so it is `dir:"reply"` rows with `mode:"formulate"` minus
`verdict:"skip"` (a skip is not evidence about a model). The metrics as run:

| | measure | threshold | why this number |
|---|---|---|---|
| M1 | class-A characters **introduced** by the polisher (CJK in `out`, `inherited_cjk` false, CJK targets excluded by `lang`) | >5% fails, 2–5% watch | above 5% the polisher is no better than the worker's own German (01 §4: 10–24% corrupted) |
| M2 | `verdict:"noop"` / calls | >30% fails | the polisher does nothing — the weak-model signature this design names itself |
| M3 | `reject`+`error`+`none` / calls | >15% fails | the guards are fighting the model |
| M4 | call `ms` p90 | >60 s fails | the reply p90 it replaced was 72.1 s (01 §8) — the bet must be cheaper than the tail |
| M5 | median `ratio` | >1.5 watch | manufactured filler creeping in before it is fatal |
| M6 | mean `verbatim` (share of DRAFT sentences reproduced word-for-word) | reported, never judged | the owner decided a re-used sentence is not a defect; it stays because "did it reword at all" is invisible in `ratio` |
| M7 | delivered rows where the reader was owed a **nameable foreign language** — the row's `target`, or in auto mode (which has none in code) the language of the `q` question — the DRAFT judges working-language with ≥8 prose words, and the shipped text judges working-language while keeping ≥60% of the draft's own words (`--working`, default English) | >10% fails, 3–10% watch | the class no hot-path guard may decide: with no target in code (auto mode) an untranslated paraphrase can only be rejected by guessing a language. Every premise is read off the TEXT, never off the model's header claim, and rows the judgment cannot reach are on neither side of the fraction — a corpus that cannot tell "English owed" from "German owed" prints `n/a`, not a clean 0% and not a false verdict. The claim-based version of this row reported `FALSIFIED 14.9% / 31.6%` on the 2026-12-11 soak, where every hit was an English-question case correctly keeping its English |
| M8 | delivered rows whose text judges to a language other than what was owed (same basis as M7) | reported, never judged | the rows no header claim describes — 62 of 318 qwen rows on 2026-12-11 carried a claim nothing could parse (`Deutsch`, `Python`, none). A word-table guess may inform a report; it may not veto an answer |

Under **100 calls** per label every share prints as `thin` and falsifies nothing
— five turns must never put a model in the dock. Per-label, never global: a
strong model's numbers do not vouch for the worker's. Class-A inherited from the
draft is excluded from M1 by design (that is the drafting model's defect and the
gate measures the polisher's), which is exactly why `inherited_cjk` is logged.
Ran against today's log it reports `no formulate-mode reply rows` — correct, and
the honest way to discover the host was never restarted.

## F3 — shipped same day as this document (owner decision)

The owner promoted F3 out of the deferred column on the spot, with the
argument that settled it: **the 100%-working-language invariant was never
achievable**, because injected memories, tool results and file content carry
the user's language regardless of what the prompt translator does. F2 was
paying a pre-start round trip (median 4.5 s, 45 % of them returning `NONE`)
for protection another layer undid — while paraphrasing every request on its
way in.

Implementation, in one commit:

- **Removed**: the F2 call site in the user branch of `message_end`, the
  `modelText` field of `TranslatorMeta`, and the user-side restore branch of
  the `context` handler. `buildPromptTranslatePrompt` **stays** — the summary
  path still uses it, and summaries are pi-generated text, not user input.
- **Added**: `buildDetectPrompt` + `parseLanguageName` + `nextUserLang` +
  `canonicalLangName` + `STICKY_WORD_FLOOR` (all pure, all unit-tested), a
  `detectLanguage()` single call, `userLang` state with `setLangState()`, a
  `piTranslator.userLang` stamp on the user message, and a transcript scan in
  the `context` handler that restores `userLang` after a restart.
- **The gate can no longer default to "already English".** The old user
  branch reset `questionIsWorkingLang = true` before judging — the exact
  shape that produced the silent-skip class of `6a325a5`/`d5f4fce`. Initial
  value is now `false`, and every path assigns explicitly through
  `setLangState`, so unknown means *attempt and surface*, never *assume*.
- **Answering what `userLang` actually controls** (stated plainly because it
  bounds what F1 and F2 may claim): it gates *whether* the reply is
  delivered through the translator, and it is log/state text. The delivered
  **language** is still inferred by the reply translator from the QUESTION,
  as before. F2's polish mode is the first place that needs the name
  explicitly. Do not describe `userLang` as "the target language setting".
- The `workingGuideline()` sentence promising "incoming user text is
  translated into English before you read it" is gone — the guideline must
  not describe a mechanism that no longer exists.
- **Not built**: a `translatePrompt` config flag. Deletion is the revert
  story; a dormant branch that nobody flips is the kind of flexibility this
  project keeps refusing. If F3 has to come back, `git revert` is the path.

Cost side, from the same log: the 98 prompt calls (13.9 translator-minutes,
45 % of them `NONE`) become one tiny detect call per human turn, and the
user's own wording is what the model reads.

Owner policy decisions (2026-10-24), binding for this plan:

- **The working-language mandate stays.** The agent keeps working in the
  machine's language; "let the agent draft in whatever language it wants"
  is rejected by the owner, not just by the review.
- **The translator stays the agent model.** Other models "may not be
  available", and the bet is that a short, clean context makes the worker
  good enough as its own translator. `PI_TRANSLATOR_MODEL` remains an
  operator override and ships unused. Counter-evidence is recorded in
  `01-findings.md` §8 (55 % unpolished answers on the weak worker, 92.8 s
  reply median on `local/smart`) and is treated as a **watch item with a
  falsification gate** (§Falsification), not as a blocker.
- **Same-language answers are re-formulated too** — "even English gets
  re-phrased". Cost is stated in §F2 and is an open question for review.

## The proposal that opened this plan (owner, 2026-10-24)

1. User prompts are no longer translated; the extension only *looks* at the
   message and *stores* the user's language.
2. The agent then works in whatever language it wants.
3. At the very end the translator gets the task of perfectly formulating the
   answer in the user's language, from a short context and one clear
   instruction — so the surface language is always perfect.

## Verdict (review run 1 + owner decisions)

| Sub-proposal | Verdict | Why |
|---|---|---|
| 1 — store the user language | **Adopt** (this plan F1) | The stored state is the real upgrade: it replaces the `questionIsWorkingLang`/`lastUserPrompt` pair that needed three fix commits (`6a325a5`, `d5f4fce`, `86077e1`), and it moves the language *out of the context*, so compaction can no longer erase it (upstream bug class: `google/adk-python#6273`, compaction loses conversation language) |
| 1 — stop translating prompts | **Defer to an opt-in flag** (F3) | The documented engine symptom is that this worker *reads a German prompt as Chinese* (`01-findings.md` §4.3) — direct reading is a bigger fidelity risk than a masked, guarded translation that preserves entities by construction. The latency argument is real but is a **model** problem, not an architecture problem (§8: the pre-start median is 4.5 s on the worker) |
| 2 — free working language for the agent | **Reject** | Deletes four protection layers (guideline, F2 prompt translation, F1 context restore, `86077e1` summary translation) and keeps one backstop that runs *after* the damage. Class-B artifacts (calques, invented compounds) survive a same-language rephrase — a context-free rephraser cannot know that `Einzeltauchraten` meant framerate — so the user gets a **fluent, perfectly written wrong answer**, which is the silent class the owner cares about most |
| 3 — always polish into the user's language | **Adopt the intent, change the mechanism** (F2) | It fixes a real documented gap (a guideline-disobedient draft passes through unpolished — today 55 % of answers on the weak worker, §8), implemented as a **repair mode inside v2**, not as a licence to draft in any language |

## F1 — stored user language

> **Superseded by F4.** The stored `userLang` existed to gate delivery; there is
> no gate. The only surviving memory is `lastLang`, used when a question-less
> machine turn needs a target. Read this section as the argument that led there.

State today is *derived per turn* from two variables and dies with the
process. v3 makes it data.

- Stamp `piTranslator: { userLang: "de" }` on the **user** message when the
  language is judged. Message metadata round-trips to the session JSONL and
  survives `--session` resume — the mechanism F1/F2 already depend on
  (`05-plan-v2.md`, "Gate passed"), so this adds no new persistence bet.
- **`nextUserLang(current, verdict, wordCount, forced) → lang`** — pure,
  unit-testable in the existing style. Sticky rule: a human message below a
  word threshold (8) *inherits* the stored language, so `"ok?"` cannot reset
  a German session; a long message, or an explicit "answer in English",
  re-judges it.
- Only **human** turns may change it. The rule from `d5f4fce` (machine-
  triggered turns — delegation reports, scheduled fires, a continue run with
  no prompt — carry no language evidence) becomes an input to
  `nextUserLang`, not a separate special case.
- **Session reload**: walk the transcript back to the latest stamped user
  message; if none, `userLang = "unknown"`, which is treated as *not* the
  working language (an attempt plus a visible failure, never a silent
  English assumption — the `05-plan-v2.md` rule "Unknown ≠ English").
- `forced` (`/translator <language>`) stays session command state and is
  **not** persisted. The reasoning-probe set stays per-process.
- **Getting the name out of the translator.** Today the protocol yields only
  `NONE` or a translation, never a language name. Extend the reply protocol:
  *first line = language name, then the translation*; parse deterministically.
  Fallback is a coarse script→language map, allowed **only for state**, never
  as the translate-or-not decision — the 05 §Rejected stance against a
  deterministic detector still stands.
- **Shadow-run is mandatory before cutover.** Compute both the old verdict
  pair and `userLang`, log divergences, and move the gates over only at zero
  divergence over real sessions. Justification is this extension's own bug
  history: three fix commits are exactly silent-skip defects in this gate
  logic, and a half-migrated gate (one handler reading `userLang`, another
  reading the verdict pair) is the same defect class.

## F2 — repair-polish mode (the adopted half of proposal 3)

> **Superseded by F4.** Its repair prompt, guards and `dir:"polish"` rows never
> shipped as a separate mode: the single formulate call always runs, so nothing
> has to *trigger*. The guard matrix below is still the reference — read
> `dir:"polish"` as `mode:"formulate"`.

- **Trigger**: the reply branch detects a draft that is **not** in the
  working language — the case that today ships raw (55 % on the weak worker).
  Detection reuses the F1 language header, or a coarse script check over
  `proseOnly(draft)` for the cheap path.
- **`buildPolishPrompt(workingName, targetName, append)`**: the DRAFT was
  written by the working agent and may have drifted. Re-derive the answer in
  the target language from the DRAFT's *content* plus the QUESTION; do not
  preserve the draft's wording where it is wrong; **add no information that
  is not in the DRAFT**. The last clause is the only defence against the new
  failure mode this mode introduces — a polisher that manufactures fluent
  filler the draft never contained.
- Prompt is short, context is fresh (~1–3k tokens) — the measured clean
  regime (`01-findings.md` §6, 12/12 probes). That is precisely the owner's
  bet, and the reason it is credible.
- Every polish logs `dir:"polish"`, plus `verdict:"noop"` when the output is
  near-identical to the draft — required because F2 skips `differsFromSource`
  (below), which would otherwise make no-ops invisible in the audit log.

### Guard matrix

| Guard | translate mode | polish mode | reason |
|---|---|---|---|
| `maskProtected` / `unmaskProtected` | keep | **keep, non-negotiable** | the only byte-identical guarantee for code fences, inline code, URLs, POSIX and Windows paths |
| `scriptGuardOk` | keep | keep unchanged (script union of QUESTION ∪ draft) | catches the polisher's *new* CJK leaks; it cannot catch a CJK artifact **inherited from the draft** because the union licenses the draft's own scripts. No setting separates the two — document it: polish does not clean class-A |
| `lengthOk` floor (0.4×) | keep | keep | a truncated answer is still a truncated answer |
| `lengthOk` ceiling | 2.5× | **relax to 4×** | "perfectly formulate" legitimately lengthens, and the current ceiling would refuse correct polish. Do **not** delete it: it is the only guard against hallucinated expansion |
| `differsFromSource` | keep | **skip** | a same-language re-formulation shares far more than 60 % of word forms with its source *by construction*; keeping it rejects correct polish constantly. The hole it opens is the Latin↔Latin meta-commentary incident (`05-plan-v2.md` Deviations) — in polish mode a meta/no-op output degrades to delivering the draft, i.e. today's behaviour: cosmetic loss, no correctness loss |

## F3 — `translatePrompt: false` (the deferred half of proposal 1)

> **Superseded: shipped, then deleted together with the feature it toggled.** No
> flag exists; deleting prompt translation *is* the revert story.

Opt-in, default `true`. When off: skip the F2 prompt call, write no
`modelText` metadata, and let the model read the user's original text.
**Everything else stays** — delivery translation, F1 restore of stored
deliveries, summary translation, polish mode, all guards. Promotion to a
default requires weeks of clean audit data plus the owner's explicit risk
acceptance, and is not part of this plan.

## Not doing

- Free working language for the agent (proposal 2) — see Verdict.
- Pinning the translator model (owner decision) — `PI_TRANSLATOR_MODEL`
  stays as an override, unused by default.
- Deleting the `lengthOk` ceiling, or going below 4×.
- A deterministic language detector as the translate-or-not decision
  (05 §Rejected stands); the coarse script map is state-only.
- Any per-language code, tables or built-in prompts (README's core rule).

## Test plan (pure-helper style, `pi-translator.test.ts`)

1. `nextUserLang`: sticky below threshold, re-judges above it, ignores
   machine turns, respects `forced`, returns `unknown` with no history.
2. `parseLanguageHeader`: name line + translation, missing header, pseudo-
   `NONE`, header that is itself a translation.
3. Prompt shape: `buildPolishPrompt` contains re-derive, QUESTION, DRAFT,
   the no-added-information clause, and the `promptAppend` rendering.
4. Guard-mode matrix: polish skips `differsFromSource`, passes a 3× output
   under the 4× ceiling, still refuses a 0.3× truncation, still refuses new
   CJK, still tolerates draft-inherited CJK (documented), logs `noop`.
5. Mask round-trip unchanged under polish (fences, paths, URLs byte-identical).
6. E2E: replay a real German draft from the audit log → polished German
   delivered, `dir:"polish"` in the log, `/translator-original` still shows
   the untouched working-language original.

## Falsification gate for the owner's model decision

The bet "the agent model translates itself well enough in a short context"
is testable and must be measured, not assumed. After F1+F2 are live, from the
audit log on **foreign-language questions**:

- share of `dir:"reply"` verdicts that are `none` (was 55 % on the weak
  worker) — F2 should absorb these as `dir:"polish"`;
- share of `fail` verdicts and of `noop` polish outputs (a polisher that
  does nothing is the weak-model signature);
- polish `ms` distribution against the §8 baselines.

If the polish layer still waves through drift at anything like that rate,
the model decision is falsified and the translator pin returns to the table
with data.

## Deploy order and live risk

The loaded copy is the **git install** under `~/.pi/agent/git/github.com/
hoeflechner/pi-translator` (`~/.pi/agent/settings.json`), not this dev repo.
Deploy = commit → **push** → `pi update --extensions` (run manually by the
owner) → sessiond restart, because a running daemon keeps the code it loaded
at boot.

1. F1 in shadow mode alone.
2. F2 polish mode.
3. Observe against the falsification gate.
4. Only then F3 as an opt-in flag.

Never ship F3 in the same restart as F1 or F2: the recurring defect class of
this extension is a half-migrated gate, and a restart boundary is what makes
"which side migrated" answerable. Existing blast-radius controls stay:
per-user `target: "off"`, trust-scoped project blocks, 0600 per-user logs,
per-instance state so `userLang` cannot leak across users.

## Open questions for review run 2

1. **"Even English is re-phrased" costs what exactly?** Today an English
   question costs one tiny `NONE` call and *zero* reply calls (log: 4
   untouched). Always-polish makes every English turn pay a full call at
   worker speed. Is there a defensible cheap bypass, or is the consistency
   worth it?
2. Is the F1 language header (name + translation in one call) sound, or does
   a separate tiny detect call cost less than it saves?
3. `scriptGuardOk` cannot clean draft-inherited CJK. Accept, or add a
   polish-mode-only strict variant that rejects *any* non-Latin script in the
   draft and falls back to delivering the draft?
4. Is the 8-word stickiness threshold sound, or should stickiness key on
   whether the *stored* language was ever judged from a long message?
5. Does `unknown` user language (fresh session, no stamped message yet,
   first turn machine-triggered) correctly attempt-and-notify, or can it
   still ship the working language silently?
6. Anything in F1 that re-opens the silent-skip class the last three commits
   closed.
