/**
 * pi-translator v3 — the agent works in the working language (English by
 * default) and the user reads their own. Since F3/F4 the user's text reaches
 * the model AS WRITTEN: no prompt translation, no detector call. What remains
 * is one context-free formulation call per final answer:
 *
 *   user types German  ───────────────────────▶ model reads German (untouched)
 *   model drafts (any language) ─formulate─▶ transcript + UI show the reader's
 *                                            language, always — same-language
 *                                            drafts are re-derived, not passed
 *   before every LLM call, `context` restores the agent's OWN working-language
 *   drafts and tool arguments (F1) → the model never reads back its own output
 *   through the target language — and appends the one-line working-language
 *   reminder at the tail of the context (a static system section loses against
 *   a long same-language context: measured 97/100 German drafts with the
 *   section present).
 *
 * The formulation answers with the language name on its first line; that header
 * is parsed and stripped before the guards and before delivery. Guards: the
 * one attempt per answer, placeholder masking (+ one named repair attempt),
 * script, length ceiling/floor, noop detection — see docs/06 for the matrix.
 *
 * Why: the locally served ultra-sparse MoE model corrupts German GENERATION in
 * long contexts (measured 10%→24% artifacts by context quartile, 01 §4) and is
 * clean in English. Its quality as a POLISHER is a separate, measured question:
 * scripts/audit-gate.mjs, M1-M6 per model label.
 * Spec docs/03 + docs/05; v3 design and decisions docs/06; measurements 01 §8.
 * No external MT. The translator model is the agent's own model unless
 * `model` is set.
 *
 * Boot: PI_TRANSLATOR=1, or a "pi-translator" block in settings.
 * Per session: /translator [on|off|auto|<language name>], /translator-original.
 * Reload after editing this file: /reload (extension code is read per session
 * start — a running session keeps its copy forever otherwise).
 * Env: PI_TRANSLATOR_WORKING, PI_TRANSLATOR_TARGET, PI_TRANSLATOR_MODEL,
 *      PI_TRANSLATOR_DEBUG=1, PI_TRANSLATOR_LOG=<file.jsonl>,
 *      PI_TRANSLATOR_CALL_TIMEOUT_MS (test seam for the call ceiling).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Which build wrote this audit row. Deciding whether a session runs reloaded
 *  code cost hours today — every spawned or reloaded instance reads the file
 *  from disk at its own start, so "did the fix land?" was unanswerable from the
 *  log. Two reads of the installed package's own .git, no subprocess at load. */
export function readRevision(dir: string): string | null {
	const read = (file: string): string | null => {
		try {
			return readFileSync(file, "utf8").trim();
		} catch {
			return null;
		}
	};
	let git = join(dir, ".git");
	const pointer = read(git); // a worktree's .git is a file: "gitdir: <path>"
	if (pointer?.startsWith("gitdir: ")) git = resolve(dir, pointer.slice("gitdir: ".length));
	const head = read(join(git, "HEAD"));
	if (head === null) return null;
	if (!head.startsWith("ref: ")) return head.slice(0, 7); // detached HEAD
	const ref = head.slice(5);
	// a worktree keeps its own HEAD, but refs and packed-refs live in the common dir
	const common = read(join(git, "commondir"));
	for (const base of [git, ...(common ? [resolve(git, common)] : [])]) {
		const sha = read(join(base, ref));
		if (sha) return sha.slice(0, 7);
		const packed = read(join(base, "packed-refs"));
		const m = packed && new RegExp(`^([0-9a-f]{40}) ${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").exec(packed);
		if (m) return m[1].slice(0, 7);
	}
	return null; // installed without .git — no revision, still logging
}

const REVISION: string | null = readRevision(dirname(fileURLToPath(import.meta.url)));

// shortcut: names for naming the working/forced language in the prompt only;
// raw code is the fallback for anything unlisted. Not a target-language table.
const LANG_NAMES: Record<string, string> = { en: "English", de: "German", fr: "French", es: "Spanish", it: "Italian" };
// "de", "German" and "german" all mean the same thing to an operator writing a
// settings block or typing /translator German.
const TARGET_LOOKUP: Record<string, string> = Object.fromEntries(Object.entries(LANG_NAMES).flatMap(([k, v]) => [[k, v], [v.toLowerCase(), v]]));

/** A claim or a remembered target arrives in whatever language the model felt like:
 *  "Deutsch" means German as surely as "de" does. Aliases exist ONLY for the five
 *  named languages — everything else stays free text, which is what keeps the two
 *  language guards honest about what they may compare. Without this, a sticky target
 *  made from the claim "Deutsch" un-named itself and switched the guard off: 32 of
 *  318 qwen rows in the 2026-12-11 soak carried exactly that header. */
const LANG_ALIASES: Record<string, string> = { deutsch: "German", deutschen: "German", englisch: "English", "französisch": "French", franzoesisch: "French", "français": "French", español: "Spanish", espanol: "Spanish", spanisch: "Spanish", italiano: "Italian", italienisch: "Italian" };

/** Is this a language the name table can name? The two guards that compare languages
 *  are only sound between names they both understand; anything else is free text. */
const knownLangName = (s: string) => Object.values(LANG_NAMES).some((n) => n.toLowerCase() === String(s ?? "").toLowerCase());

/* ---------- pure helpers (exported for pi-translator.test.ts) ---------- */

export function proseOnly(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/~~~[\s\S]*?~~~/g, " ")
		.replace(/`[^`\n]*`/g, " ")
		.trim();
}

const SCRIPT_NAMES = [
	"Latin", "Han", "Hiragana", "Katakana", "Hangul", "Cyrillic", "Arabic",
	"Hebrew", "Greek", "Thai", "Devanagari", "Bengali", "Tamil", "Telugu",
	"Gujarati", "Kannada", "Malayalam", "Gurmukhi", "Odia", "Sinhala",
	"Myanmar", "Khmer", "Lao", "Georgian", "Armenian", "Ethiopic",
	"Cherokee", "Mongolian", "Tibetan", "Thaana", "Nko",
];
// Names are Unicode-canonical (Myanmar/Odia, not Burmese/Oriya); stale
// property names are skipped so the guard compiles on any V8/Unicode.
const SCRIPT_RES: [string, RegExp][] = SCRIPT_NAMES.flatMap((s) => {
	try {
		return [[s, new RegExp(`\\p{Script=${s}}`, "u")] as [string, RegExp]];
	} catch {
		return [];
	}
});

export function scriptsOf(text: string): Set<string> {
	const found = new Set<string>();
	for (const [name, re] of SCRIPT_RES) if (re.test(text)) found.add(name);
	return found;
}

/** Spec §4.2: every script outside code fences in `outText` must also appear
 *  in QUESTION ∪ DRAFT (∪ extraAllowed). Catches the measured CJK-leak class
 *  table-free; a CJK question legitimately licenses CJK output.
 *  extraAllowed: prompt-translation passes a working-language sample — the
 *  ORIGINAL request may contain no Latin at all (pure Kana) while the
 *  translation target is the Latin working language. */
export function scriptGuardOk(outText: string, question: string, draft: string, extraAllowed = ""): boolean {
	const allowed = scriptsOf(`${question}\n${draft}\n${extraAllowed}`);
	for (const s of scriptsOf(proseOnly(outText))) if (!allowed.has(s)) return false;
	return true;
}

/** Spec §4.4: translation prose length within [0.4×, 2.5×] of draft prose. */
export function lengthOk(outText: string, draft: string, ceiling = 2.5): boolean {
	const a = proseOnly(outText).length;
	const b = Math.max(1, proseOnly(draft).length);
	return a >= 0.4 * b && a <= ceiling * b;
}

/** Latin↔Latin blind spot of the script guard: a translator that outputs
 *  working-language text (or meta-commentary) instead of translating is
 *  invisible to script checks. A real translation shares almost no word
 *  forms with the source; an untranslated output shares nearly all of them.
 *  Failing here is safe: retry, and the fallback (the original draft) is
 *  what the bad output degenerated to anyway. Short sources carry too
 *  little signal to judge → always pass. */
export function differsFromSource(outText: string, source: string): boolean {
	// proseOnly on both sides: the answer carries every masked span (code fences,
	// inline code) byte-identically by design, so counting those tokens scores them
	// as "shared words" and rejects correct output of code-dominant answers — the
	// commonest shape a coding agent writes (measured: 0.765 shared vs the 0.6
	// ceiling on a two-command fence).
	// shortcut: prose below the 8-word signal floor stays unjudgeable (a verbatim echo
	// of it passes), and masked URLs/paths outside fences still count as shared.
	const words = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []));
	const src = words(proseOnly(source));
	if (src.size < 8) return true;
	const out = [...words(proseOnly(outText))];
	if (out.length === 0) return false;
	const shared = out.filter((w) => src.has(w)).length;
	return shared / out.length < 0.6;
}

/** F3 (docs/05): mask protected spans with ⟦n⟧ placeholders before any
 *  translation call; restored verbatim afterwards. Placeholders use brackets
 *  no translator plausibly rewrites, and completeness is asserted on restore. */
// The `C:\...` branch is not decoration: on a Windows host the absolute paths this
// agent quotes constantly matched nothing and went to the translator unprotected.
// The last two branches enforce the quote rule as a GUARD, not a prompt wish:
// measured 2026-12-11, both arms silently mangled quoted material despite the rule
// (qwen changed a quoted log line's date 2026-12-11→2026-02-11 and prefixed "> ";
// gemma rewrote "Zuerst"→"Zuerz") — 2 defects in 60 quote deliveries.
// Each freezes the SMALLEST span that was actually mangled. The whole-line forms they
// replaced (`^[ \t]*>.*$`, `^<date>.*$`) froze whole sentences: a date-initial or
// blockquoted English line shipped verbatim inside a German answer, verdict "text",
// and nothing downstream can catch it (the reply path runs skipDiffers, wrongLanguage
// reads only the model's claim, lengthOk caps growth not copying). Blockquotes stay a
// prompt wish: no measured defect needed them, and prose is not content to freeze.
const PROTECTED = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`|https?:\/\/\S+|[A-Za-z]:[\\/][\w.\-\\/@]{2,}|(?:^|[\s(])~?\/[\w.\-\/@]{2,}(?![\w.-])|\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?|„[^“”\n]*(?:[“”][^“”\n]*)*[“”]/gm;

export function maskProtected(text: string): { masked: string; spans: string[] } {
	const spans: string[] = [];
	const masked = text.replace(PROTECTED, (span) => {
		// keep the leading context char the alternation may have swallowed
		const lead = span[0] === " " || span[0] === "(" ? span[0] : "";
		const body = lead ? span.slice(1) : span;
		spans.push(body);
		return `${lead}⟦${spans.length - 1}⟧`;
	});
	return { masked, spans };
}

/** Unmask + completeness check: every placeholder must appear exactly once —
 *  or the span's own bytes must, byte-identical, wherever the model chose to put
 *  them (measured 2026-12-11: a question that re-quotes the line makes the model
 *  retype it from the QUESTION and drop ⟦0⟧ — refusing that would reject correct
 *  output; a corrupted retype stays a reject, which is the point). `missing`/`dups`
 *  name the offenders so the caller can tell the model what it broke — a retry with
 *  the same bytes reproduces the same mistake, a retry with the diagnosis is a
 *  different request (owner, 2026-10-24). */
export function unmaskProtected(text: string, spans: string[]): { ok: boolean; text: string; missing: number[]; dups: number[]; typedDups: number[] } {
	const seen = new Array<number>(spans.length).fill(0);
	// Restored text and "the model's own typing" are built in ONE pass. Deriving the
	// second from the first with \u0000-delimited regions mis-paired on an odd number of
	// sentinels (a NUL surviving in the draft or the output), which re-exposed a
	// restored region to the scan — exactly the "count a span as present because
	// another span's restored text contains it" bug 50a5ff2 closed (review 2026-12-14).
	let out = "";
	let typed = "";
	let at = 0;
	for (const m of text.matchAll(/⟦(\d+)⟧/g)) {
		const start = m.index ?? 0;
		out += text.slice(at, start);
		typed += text.slice(at, start);
		at = start + m[0].length;
		const i = Number(m[1]);
		if (!Number.isInteger(i) || i < 0 || i >= spans.length) {
			out += m[0];
			typed += m[0]; // a fabricated placeholder is the model's own typing → still caught below
			continue;
		}
		seen[i]++;
		out += spans[i]; // restored bytes are never counted as the model's own typing
	}
	out += text.slice(at);
	typed += text.slice(at);
	// The placeholder's own bytes, or the same content retyped without its markdown or
	// quotation-mark wrappers (measured 2026-12-11: gemma retyped `> warning: …` as a
	// bare line, and a „…" span with the proper closing glyph " — content byte-identical,
	// wrapper normalized; the quote rule protects the material, the wrappers are
	// formatting the model may render; the >= 8 floor keeps a wrapper-only span from
	// stripping to "" and accepting anything). Retyped bytes must appear OUTSIDE the
	// restored placeholders: spans nest (an inline-code `2026-… ms` contains the bare
	// log-line span), and counting a span as present because another span's restored
	// text happens to contain it would silently accept a dropped quote.
	const stripWrapper = (s: string) => s.replace(/^`+|`+$/g, "").replace(/^>[ \t]?/, "").replace(/^[\s„“”"']+|[\s„“”"']+$/g, "");
	const retyped = (i: number) => {
		if (seen[i] !== 0 || !spans[i]) return false;
		if (typed.includes(spans[i])) return true;
		const bare = stripWrapper(spans[i]);
		// shortcut: content-anywhere — a phrase dropped from its own sentence can be
		// waived by a coincidental identical phrase elsewhere in the model's typing
		// (review m4); upgrade to a positional check only if that class is ever measured.
		return bare.length >= 8 && typed.includes(bare);
	};
	const ok = seen.every((n, i) => n === 1 || retyped(i)) && !/⟦\d+⟧/.test(typed); // typed, not out: protected content that LEGITIMATELY contains a ⟦0⟧ (any answer about this extension) restored into out and caused an un-nameable reject loop (review 2026-12-11, m5)
	// A placeholder used exactly once AND the same bytes also typed by the model is not
	// a loss — the reader sees the span twice. Reported (dups, and `dup_typed` on the
	// audit row), never rejected: refusing a correct answer over a duplicate is worse
	// than a repeated log line (review 2026-12-14; base could not produce this, because
	// the retyped copy used to be the thing that rescued a missing placeholder).
	const isDup = (n: number, i: number) => n > 1 || (n === 1 && !!spans[i] && typed.includes(spans[i]));
	const dups = seen.map(isDup).map((d, i) => (d ? i : -1)).filter((i) => i >= 0);
	return { ok, text: ok ? out : text, missing: seen.map((n, i) => (n === 0 && !retyped(i) ? i : -1)).filter((i) => i >= 0), dups, typedDups: dups.filter((i) => seen[i] === 1) };
}

/** Spec §3 {append}: general ("*") entries verbatim, per-language labeled. */
export function renderAppend(append: Record<string, string> | undefined): string {
	const general: string[] = [];
	const labeled: string[] = [];
	for (const [key, value] of Object.entries(append ?? {})) {
		const t = String(value ?? "").trim();
		if (!t) continue;
		if (key === "*") general.push(t);
		else labeled.push(`[${key}] ${t}`);
	}
	const lines = [...general, ...labeled];
	if (lines.length === 0) return "";
	return (
		"\nStyle additions (apply the general ones always; apply a labeled one only when you translate into that language):\n" +
		lines.join("\n")
	);
}

const PLACEHOLDER_RULE =
	"Keep placeholders like ⟦0⟧ exactly as they appear — never translate, remove, reorder or duplicate them.";

/** Spec §3: the ONE generic reply template. `forced` replaces the
 *  detect/NONE block; no passthrough then. */

/** The worker-side guideline, injected as system prompt section
 *  `pi_translator` while enabled. Without this the model drafts directly in
 *  the user's language (AGENTS.md, memories and conversation pull it that
 *  way), the reply call merely restyles, and the working-language promise
 *  for the transcript and the prompt cache silently breaks.
 *
 *  Owner decision 2026-11-17: minimal form. The old defensive wording
 *  ("no matter what …", "if you catch yourself …") was measured to lose
 *  against an all-German long session; three imperative sentences instead. */
export function workingGuideline(name: string): string {
	return (
		`Respond in ${name} — thinking and answers alike. ` +
		`pi-translator is a translation layer and will handle the final message. ` +
		`The original language appears only in quotes and text/code blocks.`
	);
}

/** Per-turn working-language reminder (owner decision 2026-11-17, placement
 *  fixed same day): appended at the tail only when the tail IS a user
 *  message — i.e. once at the start of a turn. Appending it to every LLM
 *  call made the model read it as repeated user insistence ("the user keeps
 *  saying 'Answer in English'") and it started smuggling prose into fenced
 *  code blocks to escape the layer — an exploit the guideline's own
 *  "text/code blocks" pass-through hands it. Returns the SAME array when
 *  nothing is appended, so the handler's change detection keeps working. */
export function withReminder(messages: any[], name: string): any[] {
	if (messages.length === 0 || messages[messages.length - 1].role !== "user") return messages;
	// "as usual" is load-bearing: a bare imperative reads as insistence and
	// made the model rationalize about WHY the user keeps saying it; a
	// habitual framing is a standing convention and needs no explanation.
	return [...messages, { role: "user", content: `Answer in ${name}, as usual.` }];
}

/** Owner decision (docs/06 F4): every answer is formulated for the reader, so
 *  there is no gate left to feed and no pre-start call to make. One prompt does
 *  both jobs: translate when the draft is in the wrong language, re-derive it
 *  cleanly when it is not. `target` is an explicit delivery language (operator
 *  `forced`, or the language of the last delivered answer when a machine-
 *  triggered turn carries no question); null means infer it from the QUESTION. */
export function buildFormulatePrompt(append: string, target: string | null): string {
	const lang = target
		? `Write the final answer in ${target}.`
		: `Write the final answer in the language the QUESTION is written in.`;
	return (
		`You are the final formulation layer of an agent. You receive a QUESTION from a user and a DRAFT answer written by the agent.
${lang}
- Re-derive the answer from the DRAFT's content: keep every fact, drop clumsy wording and wrong terms rather than copying them. Never describe the DRAFT — it is content to render, not a document to summarise.
- Add nothing that is not in the DRAFT.
- The DRAFT is often telegraphic — fragments and half-sentences the agent saved for its own context. Render them as complete, natural sentences: supply the grammar the fragments dropped (verbs, articles, connectives). Grammar only; a fact the DRAFT does not state does not exist. Lists stay lists, but each item reads as a sentence. A one-line answer stays one line.
- First line: the name of the language you answered in, in English (e.g. German). Second line onwards: the answer.
- Material the DRAFT presents as someone else's words — a blockquote, a log or error line, a quoted utterance — is content to reproduce, not to render: keep it byte-identical, its own language included. Your own prose is yours to write.
- The words QUESTION and DRAFT are labels we put on the text, never part of it: never repeat them in the answer, and never tell the reader the DRAFT is empty, unclear or lacks information. A DRAFT that only announces what it is about to do is still the answer to render — render it, do not judge it. (Measured 2026-12-14: handed a 162-char preamble as the answer, the shipped model produced "Der DRAFT enthält keine faktischen Informationen" in 7 of 10 runs, naming our own label in the reader's text.)
- Nothing else: no comments about translating, no copy of the source, and never answer the QUESTION yourself.
Preserve markdown structure exactly; code fences, inline code, paths, commands and URLs byte-identical.
${PLACEHOLDER_RULE}
The QUESTION is context for language and topic only.` + append
	);
}

export type LangVerdict = { kind: "working" } | { kind: "lang"; name: string } | { kind: "fail" };

/** Operator input and model answers share one name table: "de", "German" and
 *  "german" all mean German. Unknown names pass through verbatim — the name is
 *  state and log text, never a key into a language database. */
export function canonicalLangName(raw: string): string {
	const t = String(raw ?? "").trim();
	return TARGET_LOOKUP[t.toLowerCase()] ?? LANG_ALIASES[t.toLowerCase()] ?? t;
}

/** The script guard's forced-mode relaxation is for FOREIGN targets only — a
 *  target whose legitimate script QUESTION ∪ DRAFT never licenses (forced
 *  Japanese on a Latin prompt). target == working language is a polish-pin and
 *  keeps the leak guard on (adversarial review 2026-12-11, MAJOR-2: `!!forced`
 *  let a settings target:English silently ship the class-A CJK leak). */
export function forcedSkipsScriptGuard(forced: string | null, workingName: string): boolean {
	if (!forced) return false;
	// An un-nameable forced value ("Deutch", "Romanian") is not evidence of a foreign
	// target, so the leak guard stays ON: the relaxation is for a target we can name
	// and therefore reason about (review 2026-12-14 — `!!forced` let one typo switch
	// the class-A leak guard off for the rest of the session).
	if (!knownLangName(canonicalLangName(forced))) return false;
	return canonicalLangName(forced).toLowerCase() !== canonicalLangName(workingName).toLowerCase();
}

/** Parse a one-word language answer. Strict on purpose: a chatty answer ("This
 *  is German") is a model that started talking, which is a FAIL, not a name —
 *  guessing from it would silently pick a target. */
export function parseLanguageName(raw: string, workingName: string): LangVerdict {
	const t = String(raw ?? "")
		.trim()
		.replace(/^["'“”]+|["'“”].*$/g, "")
		.replace(/[.!:;]+$/, "")
		.trim();
	if (!t) return { kind: "fail" };
	if (/^none$/i.test(t)) return { kind: "working" };
	if (t.toLowerCase() === workingName.toLowerCase()) return { kind: "working" };
	if (t.split(/\s+/).length > 3 || !/^[A-Za-z][A-Za-z -]{1,29}$/.test(t)) return { kind: "fail" };
	return { kind: "lang", name: canonicalLangName(t) };
}

/** The formulate call answers "<language name>\n<text>". A model that skipped
 *  the header must not lose its answer: the whole reply is then the text, with
 *  the language unknown (docs/06 R2 — never let the name line reach the model
 *  or the transcript as answer content). */
export function splitLanguageHeader(raw: string): { lang: string | null; text: string } {
	const t = String(raw ?? "").trim();
	const i = t.indexOf("\n");
	if (i < 0) return { lang: null, text: t };
	const v = parseLanguageName(t.slice(0, i), "");
	if (v.kind !== "lang") return { lang: null, text: t };
	return { lang: v.name, text: t.slice(i + 1).trim() };
}

/** Share of the DRAFT's sentences (>=6 words) that the formulation reproduces
 *  verbatim. ratio cannot see this: a faithful re-derivation has ratio ~1.0 by
 *  design, so "did it actually reword?" needs its own number. Measured basis:
 *  0.61 with the old instruction, 0.31 with the current one (same 15 s). */
export function verbatimShare(draft: string, out: string): number {
	const norm = (x: string) => x.replace(/\s+/g, " ").trim();
	const sentences = draft.split(/(?<=[.!?])\s+/).map(norm).filter((x) => x.split(" ").length >= 6);
	if (!sentences.length) return 0;
	const o = norm(out);
	return sentences.filter((x) => o.includes(x)).length / sentences.length;
}

/** Share of the OUTPUT's content words that the DRAFT already contains. The
 *  untranslated-paraphrase signature: a formulation that only edits the DRAFT's own
 *  words keeps most of them (measured 0.67–0.75 when a German-bound answer shipped
 *  in English, verdict "text"), while a real translation of the same draft sits at
 *  0.07. Code is excluded by proseOnly — otherwise every code answer reads as a copy. */
export function sharedWordShare(draft: string, out: string): number {
	const words = (x: string) => new Set(proseOnly(x).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3));
	const d = words(draft);
	const o = [...words(out)];
	if (!o.length) return 0;
	return Number((o.filter((w) => d.has(w)).length / o.length).toFixed(2));
}

/** The formulate call names the language it answered in, and nothing compared that
 *  to the language we owe the reader — so "translate this" answered with lightly
 *  edited English shipped as a translation (measured 2026-12-11: 4/10 turns on one
 *  model, 1/20 on the other, every one of them verdict "text"). Only a claim that
 *  normalises to a language we know may reject: "Deutsch" and "Python" must pass,
 *  or a naming accident throws away a good answer. It only runs when a target is
 *  KNOWN (forced, or the last delivered answer) — with none, judging the claim means
 *  guessing a language, which is the failure this extension refuses. */
export function wrongLanguage(claim: string | null | undefined, target: string | null): boolean {
	if (!claim || !target) return false;
	const c = canonicalLangName(claim).toLowerCase();
	if (!knownLangName(c)) return false;
	// Both sides must name a language we know. A typo'd target (`/translator Deutch`,
	// or settings "Deutch") is free text, and comparing a known claim against it
	// rejected EVERY answer forever — the guard that exists to catch one bad class
	// throwing away every good one (review 2026-12-14).
	const t = canonicalLangName(target).toLowerCase();
	if (!knownLangName(t)) return false;
	return c !== t;
}

/** True when the DRAFT itself carries non-Latin script — the case scriptGuardOk
 *  cannot police (its union licenses the draft's own scripts), so it is logged
 *  instead: inherited class-A is a count, not a shrug (docs/06 R4/R7). */
export function foreignScriptIn(text: string): boolean {
	const scripts = scriptsOf(text);
	return ["Han", "Hiragana", "Katakana", "Hangul", "Cyrillic"].some((sc) => scripts.has(sc));
}

/** Whitespace/case-normalised text: the equality that defines a polisher that
 *  did nothing (docs/06 R6 — a percentage threshold would reject light edits). */
export function normText(s: string): string {
	return String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Output ÷ draft prose length, logged with every formulation so invented
 *  filler is countable (docs/06 R4/R7 M5) instead of a prompt wish. */
export function ratioOf(outText: string, draft: string): number {
	const b = Math.max(1, proseOnly(draft).length);
	return Math.round((proseOnly(outText).length / b) * 100) / 100;
}

/** Summary direction (docs/05 F7): pi builds compaction/branch summaries from
 *  the STORED user-language deliveries, so the model would otherwise read its own
 *  work back in the user's language. Faithful translation, not restyled. */
export function buildPromptTranslatePrompt(workingName: string): string {
	return `You are a translation engine. Translate the USER REQUEST into ${workingName}.
- If the request is already in ${workingName}, reply with exactly: NONE
- Never answer the request; never comment on it; add and omit nothing.
- Keep technical content (code, paths, commands, URLs, versions, error strings) byte-identical.
${PLACEHOLDER_RULE}
Output only the ${workingName} request text.`;
}

/* ---------- settings (same file layout @samfp/pi-memory reads) ---------- */

interface TailSettings {
	working?: string;
	target?: string;
	model?: string;
	promptAppend?: Record<string, string>;
	debug?: boolean;
	log?: string;
}

function readBlock(path: string): TailSettings | null {
	try {
		const block = JSON.parse(readFileSync(path, "utf-8"))?.["pi-translator"];
		if (block && typeof block === "object") return block as TailSettings;
	} catch {
		/* missing or invalid file = no block */
	}
	return null;
}

/** Trust-scoped settings (review MAJOR): model/log/debug/promptAppend steer
 *  where plaintext goes, so the PROJECT block is read only when pi itself
 *  trusts the folder (`ctx.isProjectTrusted()`) — the same gate pi applies to
 *  project settings. An untrusted clone can no longer reroute the translator
 *  model, enable silent plaintext logging, or inject prompt text. User-global
 *  is the base; a trusted project block overrides per key. */
function loadSettings(cwd: string, projectTrusted: boolean): TailSettings | null {
	const base = readBlock(join(homedir(), ".pi", "agent", "settings.json"));
	const project = projectTrusted ? readBlock(join(cwd, ".pi", "settings.json")) : null;
	if (!base) return project;
	if (!project) return base;
	return { ...base, ...project, promptAppend: { ...base.promptAppend, ...project.promptAppend } };
}

/* ---------- message metadata ---------- */

interface TranslatorMeta {
	/** assistant messages: the working-language draft the model actually wrote */
	original?: string;
}
const META_KEY = "piTranslator";

/** Replace the FIRST text block in place, drop the others: multimodal blocks
 *  (images…) keep their original positions — "image, then question" must not
 *  become "question, then image" for the model. */
export function replaceText(content: any[], text: string): any[] {
	const idx = content.findIndex((b: any) => b.type === "text");
	if (idx < 0) return [...content, { type: "text", text }];
	const after = content.slice(idx + 1).filter((b: any) => b.type !== "text");
	return [...content.slice(0, idx), { ...content[idx], type: "text", text }, ...after];
}

/* ---------- translation attempt ---------- */

/** `error` = the call itself broke; `reject` = a guard refused the output.
 *  The split is the whole point: a guard rejection is deterministic, so the
 *  identical retry can only produce the same rejection and burn a second call
 *  (measured: it doubled cost + latency on every turn of a code-dominant answer).
 *  `why: "timeout"` is not retried either — a slow model retried is a double stall. */
/** One guard set for every outbound call; `header` marks formulate mode, where
 *  the model returns a language-name line before the answer. */
type Guards = { question: string; draft: string; spans: string[]; rejectNone: boolean; extraAllowed?: string; skipDiffers?: boolean; skipScript?: boolean; header?: boolean; targetName?: string | null };

type Attempt = { kind: "none" } | { kind: "text"; text: string; lang?: string; typedDups?: number[]; stop?: string } | { kind: "error"; why: "transport" | "timeout" | "aborted"; msg?: string } | { kind: "reject"; guard: string; hint?: string; missing?: number[]; dups?: number[]; raw?: string };

/** Anything but a usable translation or an explicit NONE. */
const failed = (a: Attempt) => a.kind === "error" || a.kind === "reject";

// Hard ceiling on one translator call (the summary direction — since F4 nothing else
// uses it). ctx.signal is pi's run-abort signal and is undefined whenever the agent is
// not streaming, so without this a hanging endpoint stalled the turn forever with nothing
// said at all. 25 s was the value while the only payload was a short prompt translation;
// the real payloads are compaction summaries, and measured 2026-12-15 the real one is
// 20 342 chars, which gemma at reasoning `low` answers in 52-76 s truncated and 119 s
// complete. The ceiling killed it every time, so the summary simply never arrived.
// Three minutes bounds a hang without pretending a two-minute job is one.
const CALL_TIMEOUT_MS = 180000;
// The 3 min ceiling STAYS bounded (owner decision 2026-12-15: keep reasoning `low`,
// lengthen the timeout instead of downgrading the level). Formulate gets five minutes
// (owner request, 2026-10-24: "mach einfach mal das timeout 5min und wir sehen was
// rauskommt"). It is not a translation any
// more — the model retypes the whole answer, and measured worker speed is ~11 s
// per 1000 output characters, so a 3k-char answer legitimately needs 30-60 s.
const FORMULATE_TIMEOUT_MS = 300000;
// Thinking level for the formulation call. EMPTY = send no level at all and let
// the endpoint use its own default (owner decision 2026-11-01: "setze es garnicht,
// weil wenn das jeweilige model keine oder andere settings hat wird es unpraktisch").
// A level we choose breaks on models that expose no such option or name their
// levels differently — this class of endpoint outright rejects "minimal"
// ("Supported types are xhigh (default), medium, and low"). Field numbers, for
// the record: this worker's default is xhigh (12,788 completion tokens for 6,700
// chars, median answer latency up from 16.9 s), while "low"/"medium" answer in
// 9-15 s but COPY the draft (ratio 1.00) instead of re-deriving it. So the level
// is the polish knob — and it belongs to the endpoint, not to us.
const FORMULATE_REASONING = "";
// Same reasoning for the formulation call as an operator knob, for endpoints
// whose OWN default is a thinking model: measured 2026-12-11 on a locally served
// gemma-4-26b-a4b-it (PolyStrata), a request that names no level spent 1650 chars
// of reasoning and returned content="", so a formulation call silently got nothing.
// Empty (the default) keeps sending no level and leaves it to the endpoint — the
// reasoning above stays true; this only lets one endpoint be pinned without
// hard-coding a level every other endpoint has to survive.
function formulateReasoning(): string {
	return process.env.PI_TRANSLATOR_FORMULATE_REASONING ?? FORMULATE_REASONING;
}
// The level for the TRANSLATE direction (user prompt → working language, and summaries):
// one call on every non-working-language question, so it is the hot path.
// "minimal" lived here for a year and never arrived: the shipped translator 400s on it
// ("Supported types are xhigh (default), medium, and low", measured 2026-12-14), the probe
// then retried with NO level — and no level on that endpoint means thinking, 7064 reasoning
// chars and 14.1 s for a 600-char payload against 1.2 s with none. "low" is accepted and
// answered by both gpustack models (qwen 2.5 s / 238 chars thinking, gemma 15.2 s / 2130),
// so it asks for a cheap cap instead of one that is guaranteed to be refused. The per-session
// probe still covers an endpoint that refuses it, and "" sends no level at all.
export const TRANSLATE_REASONING = "low";
export function translateReasoning(): string {
	return process.env.PI_TRANSLATOR_TRANSLATE_REASONING ?? TRANSLATE_REASONING;
}
// Output ceiling per call, so the endpoint cannot spend the model row's chat-sized
// budget on one translation: pi passes Model.maxTokens, and the local gemma row
// allows 32 000 — eight minutes at the measured 66 tok/s decode, against a 3 min
// call ceiling. The translate cap was 2048 on the theory that no translation can
// need more; that was true while the only payload was a prompt, and false for the one
// caller that is left. Measured 2026-12-15 on the real 20 342-char compaction summary:
// 2048 → 5 954 chars back (29 %, finish=length), 8192 → 19 981 chars, complete. Same
// size as formulate now; the guard below catches a call that still comes back short.
const TRANSLATE_MAX_TOKENS = 8192;
const FORMULATE_MAX_TOKENS = 8192;
/** Read per call, not at module load: lets a test drive the timeout path
 *  without waiting for the real ceiling. */
export function callCeilingMs(formulate: boolean): number {
	return Number(process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS) || (formulate ? FORMULATE_TIMEOUT_MS : CALL_TIMEOUT_MS);
}

// Translator call. reasoning "minimal": translation needs no thinking, and the
// measured empty-completion class (01-findings §5) is a thinking-budget
// overflow — cap it at the lowest level here. Some models reject that thinking
// level outright (field report: one locally served MoE endpoint answers
// "error" with empty content) — one probe per model, then call without it.
// The probe Set is PER SESSION (factory scope, passed in): a module-scoped Set
// in a multi-session host process lets one session's transient network blip
// permanently flip every user's sessions on that model (review MEDIUM).
async function callTranslator(ctx: any, model: any, systemPrompt: string, payload: string, reasoningUnsupported: Set<string>, timedOut: { v: boolean }, ceilingMs: number, reasoning: string, formulate: boolean): Promise<any> {
	// An AbortSignal never re-fires "abort": a run that was already cancelled (the
	// rpc abort measured 2026-12-11 runs message_end with ctx.signal ABORTED) would
	// register the relay, never fire it, and deliver a translation of the truncated
	// draft — 5/5 aborted turns shipped one, 3-5.6 s each. Check before the call,
	// the way pi-ai itself refuses a request handed an aborted signal.
	if (ctx.signal?.aborted) return { stopReason: "aborted", content: [] };
	const key = `${model.provider}/${model.id}`;
	const request = { systemPrompt, messages: [{ role: "user", timestamp: Date.now(), content: payload }] };
	const ctrl = new AbortController();
	const timer = setTimeout(() => {
		timedOut.v = true;
		ctrl.abort();
	}, ceilingMs);
	const relay = () => ctrl.abort();
	ctx.signal?.addEventListener?.("abort", relay);
	const opts: any = { signal: ctrl.signal, maxTokens: formulate ? FORMULATE_MAX_TOKENS : TRANSLATE_MAX_TOKENS, timeoutMs: ceilingMs };
	if (reasoning && !reasoningUnsupported.has(key)) opts.reasoning = reasoning;
	try {
		const out = await ctx.modelRegistry.streamSimple(model, request, opts).result();
		const text = (out.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
		// The probe only exists for a level we asked for: with no option sent there is
		// nothing to fall back from, and retrying an empty answer would be a plain
		// second call, not a probe.
		if (!reasoning || text || reasoningUnsupported.has(key)) return out;
		reasoningUnsupported.add(key);
		return await ctx.modelRegistry.streamSimple(model, request, { signal: ctrl.signal, maxTokens: opts.maxTokens, timeoutMs: opts.timeoutMs }).result();
	} finally {
		clearTimeout(timer);
		ctx.signal?.removeEventListener?.("abort", relay);
	}
}

async function translateOnce(
	ctx: any,
	model: any,
	systemPrompt: string,
	payload: string,
	guards: Guards,
	reasoningUnsupported: Set<string>,
	timedOut: { v: boolean },
): Promise<Attempt> {
	try {
		const out = await callTranslator(ctx, model, systemPrompt, payload, reasoningUnsupported, timedOut, callCeilingMs(!!guards.header), guards.header ? formulateReasoning() : translateReasoning(), !!guards.header);
		// pi-ai reports an aborted stream as "aborted", not "error" — with a partial
		// body that would have passed for a finished translation (the truncated-answer
		// class). "aborted" never retries: it is either our ceiling firing again or pi
		// tearing the run down, and a second call doubles what the user is waiting for.
		if (out.stopReason === "error" || out.stopReason === "aborted")
			return {
				kind: "error",
				why: timedOut.v ? "timeout" : out.stopReason === "aborted" ? "aborted" : "transport",
				// What the endpoint actually said. `reason:"transport"` alone sent us guessing
				// twice on 2026-12-14 — once for a 400 ("Unexpected reasoning effort minimal")
				// and once for an empty completion — and both were answerable from one field.
				...(out.errorMessage ? { msg: String(out.errorMessage).slice(0, 200) } : {}),
			};
		const raw = (out.content as any[])
			.filter((b) => b.type === "text")
			.map((b) => b.text)
			.join("")
			.trim();
		// Same class: an abort often yields stopReason "stop" with empty content.
		if (!raw) return { kind: "error", why: timedOut.v ? "timeout" : "transport", msg: "empty completion" };
		// exact match only: pseudo-NONE answers are translation attempts
		// (spec §2), never passthrough.
		if (!guards.rejectNone && raw === "NONE") return { kind: "none" };
		const restored = unmaskProtected(raw, guards.spans);
		if (!restored.ok) {
			// "you lost a placeholder" is actionable, and the model rarely loses the
			// same one twice when it is told which one — so this rejection carries the
			// diagnosis for translateWithRetry's single repair attempt.
			const named = (list: number[]) => (list.length ? list.map((i) => `⟦${i}⟧`).join(", ") : "none");
			const last = Math.max(0, guards.spans.length - 1);
			return {
				kind: "reject",
				guard: "placeholders",
				missing: restored.missing,
				dups: restored.dups,
				raw, // what the model actually wrote — without it a reject is un-debuggable from the log
				hint: `Your previous answer broke the placeholders. The DRAFT contains ${guards.spans.length} of them, ⟦0⟧…⟦${last}⟧, and your answer must contain EACH exactly once. Missing from your answer: ${named(restored.missing)}. Used more than once: ${named(restored.dups)}. Redo the answer and keep every placeholder in place.`,
			};
		}
		// Forced target: the allowed-script set can only be derived from
		// QUESTION ∪ DRAFT, so a legitimately forced non-Latin target (e.g.
		// /translator Japanese with a Latin question) could never pass. The
		// leak-class guard is off in forced mode — deliberate, operator request.
		// Formulate mode: the answer carries a language-name line. Strip it BEFORE
		// the guards and before returning, or the name leaks into the transcript and
		// into the model's own future context (docs/06 R2).
		let text = restored.text;
		let lang: string | undefined;
		if (guards.header) {
			const h = splitLanguageHeader(text);
			text = h.text;
			lang = h.lang ?? undefined;
			if (!text) return { kind: "reject", guard: "empty" };
		}
		if (!guards.skipScript && !scriptGuardOk(text, guards.question, guards.draft, guards.extraAllowed ?? "")) return { kind: "reject", guard: "script" };
		// The model's own language claim vs the language we owe the reader. Deliberately
		// silent when the target is unknown (auto mode, no remembered answer): guessing a
		// language from a word table is the failure mode this extension refuses.
		if (guards.header && wrongLanguage(lang, guards.targetName ?? null)) return { kind: "reject", guard: "wrong-language" };
		const typedDups = restored.typedDups; // reported on the row, never a reject
		// Terse drafts (prose under ~80 chars) translate disproportionally
		// longer in inflecting targets; refusing correct output is worse.
		// A formulation that re-derives wording legitimately lengthens; 4× still
		// caps invented paragraphs (docs/06 guard matrix — never delete the ceiling).
		if (proseOnly(guards.draft).length >= 80 && !lengthOk(text, guards.draft, guards.header ? 4 : 2.5)) return { kind: "reject", guard: "length" };
		// A summary must come back whole. This direction rewrites a document into the
		// working language, so losing half of it is never a translation — measured: 5 954
		// of 20 342 chars at the old 2048-token cap, which the raised ceiling would now
		// have delivered into the model's context instead of failing harmlessly. Rejecting
		// keeps the source summary as it is, which is the lossless side of the trade.
		if (!guards.header && proseOnly(guards.draft).length >= 80 && proseOnly(text).length < proseOnly(guards.draft).length * 0.5)
			return { kind: "reject", guard: "truncated" };
		if (!guards.skipDiffers && !differsFromSource(text, guards.draft)) return { kind: "reject", guard: "overlap" }; // untranslated/meta output
		return { kind: "text", text, lang, stop: out.stopReason, ...(typedDups.length ? { typedDups } : {}) };
	} catch {
		if (timedOut.v) return { kind: "error", why: "timeout" };
		// pi's run-abort reaching us through the fetch (undici throws AbortError) is not
		// a transport fluke — labelling it so would spend a retry on a run the user ended.
		if (ctx.signal?.aborted) return { kind: "error", why: "aborted" };
		return { kind: "error", why: "transport" };
	}
}

/* ---------- extension ---------- */

export default function (pi: ExtensionAPI) {
	let settings: TailSettings | null | undefined; // undefined = not loaded yet
	let enabled = process.env.PI_TRANSLATOR === "1";
	let forced: string | null = null;
	let targetResolved = false;
	let lastUserPrompt = "";
	// Language of the last delivered answer. The ONLY use is a machine-triggered
	// turn (delegation report, scheduled fire) that carries no question: without
	// it there is no evidence at all, and guessing is the silent-skip class.
	let lastLang: string | null = null;
	let lastOriginal = "";
	// reasoning-probe state lives HERE, per extension instance (per session):
	// in a shared host process a module-level Set would let one session's
	// transient failure degrade every other session on that model, forever.
	const reasoningUnsupported = new Set<string>();
	const chmoddedLogs = new Set<string>();
	// working-language text of already-seen summaries, keyed by text digest
	const summaryCache = new Map<string, string | null>();

	const dbg = (msg: string) => {
		if (process.env.PI_TRANSLATOR_DEBUG === "1" || settings?.debug) console.error(`[pi-translator] ${msg}`);
	};
	const notify = (ctx: any, msg: string) => {
		// ctx.hasUI means a dialog-capable UI is available; in --print and dialog-less
		// RPC modes a warning raised there vanishes entirely, and a silent fallback to
		// the working language is exactly the failure nobody notices.
		if (ctx.hasUI) ctx.ui.notify(`pi-translator: ${msg}`, "warning");
		else console.error(`[pi-translator] WARNING: ${msg}`);
		dbg(msg);
	};
	const logLine = (rec: Record<string, unknown>) => {
		const file = process.env.PI_TRANSLATOR_LOG ?? settings?.log;
		if (!file) return;
		try {
			// The record contains the FULL plaintext of one translation (in+out)
			// — a complete bilingual transcript of the session. owner-only, and
			// fix up files created by older versions or other writers.
			// appendFileSync does not create the parent dir and the catch below would
			// swallow the ENOENT, so a deleted log dir would mean silent no-logging.
			mkdirSync(dirname(file), { recursive: true });
			appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), rev: REVISION, ...rec }) + "\n", { mode: 0o600 });
			if (!chmoddedLogs.has(file)) {
				try {
					chmodSync(file, 0o600);
				} catch {
					/* foreign-owned file: keep logging, keep trying */
				}
				chmoddedLogs.add(file);
			}
		} catch {
			/* logging must never break delivery */
		}
	};

	function ensureSettings(ctx: any) {
		if (settings !== undefined) return;
		settings = loadSettings(ctx.cwd, typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false);
		if (!targetResolved) {
			const s = settings ?? {};
			if (settings && (s.target ?? "auto") !== "off") enabled = true; // a configured block means intent
			const target = process.env.PI_TRANSLATOR_TARGET ?? s.target ?? "auto";
			if (target === "off") enabled = false;
			else if (target !== "auto") forced = targetName(target);
			// NO forced===working neutralisation here. It assumed the draft is in the
			// working language, but the draft follows the QUESTION: a German question
			// yields a German draft, and forcing English over it is exactly the point
			// (measured 2026-12-11: "target": "English" delivered 5/5 German answers
			// while /translator English — the same forced, set via command — worked).
			// The formulation call happens regardless (owner policy: formulate every
			// answer), so the shortcut saved nothing and discarded only the
			// forced-mode guards. targetName stays operator free text.
			if (forced) dbg(`forced target: ${forced}`);
			targetResolved = true;
		}
	}

	const workingName = () => {
		const w = process.env.PI_TRANSLATOR_WORKING ?? settings?.working ?? "en";
		return LANG_NAMES[w] ?? w;
	};
	const modelOverride = () => process.env.PI_TRANSLATOR_MODEL || settings?.model || null;

	/** A delivery target is operator free text — "de", "German", "german". Name it
	 *  the way the prompt needs instead of sending "translate the DRAFT into de". */
	const targetName = (raw: string) => canonicalLangName(raw);

	// Translator defaults to the agent's own model; an env/settings override
	// pins a different one (e.g. a clean, larger model behind a weak worker).
	function resolveTranslator(ctx: any): { model: any; label: string } | null {
		const spec = modelOverride();
		if (spec) {
			const [provider, ...rest] = spec.split("/");
			const model = ctx.modelRegistry.find(provider, rest.join("/"));
			return model ? { model, label: spec } : null;
		}
		return ctx.model ? { model: ctx.model, label: `${ctx.model.provider}/${ctx.model.id}` } : null;
	}

	async function translateWithRetry(
		ctx: any,
		translator: { model: any; label: string },
		systemPrompt: string,
		source: string,
		guards: Guards,
		direction: "prompt" | "reply" | "summary",
	): Promise<Attempt> {
		const masked = maskProtected(source);
		const payload =
			direction === "reply"
				? `QUESTION:\n${guards.question}\n\nDRAFT:\n${masked.masked}`
				: `USER REQUEST:\n${masked.masked}`;
		const t0 = Date.now();
		const timedOut = { v: false };
		let attempt = await translateOnce(ctx, translator.model, systemPrompt, payload, { ...guards, spans: masked.spans }, reasoningUnsupported, timedOut);
		// retry only what could have been a fluke — see the Attempt comment
		if (attempt.kind === "error" && attempt.why === "transport") attempt = await translateOnce(ctx, translator.model, systemPrompt, payload, { ...guards, spans: masked.spans }, reasoningUnsupported, timedOut);
		// Losing a placeholder is not deterministic once the model is told WHICH one
		// it lost: that request differs from the first, so "never retry a rejection"
		// does not apply. Bounded — if the first attempt already ran most of the way
		// to the ceiling the endpoint is slow, and a second call only doubles a stall
		// the user is sitting through.
		const repairHint = attempt.kind === "reject" && attempt.guard === "placeholders" ? attempt.hint : undefined;
		const placeholderRepair = !!repairHint && Date.now() - t0 < callCeilingMs(!!guards.header) * 0.6;
		if (placeholderRepair) attempt = await translateOnce(ctx, translator.model, systemPrompt, `${payload}\n\nATTENTION:\n${repairHint}`, { ...guards, spans: masked.spans }, reasoningUnsupported, timedOut);
		logLine({
			dir: direction,
			model: translator.label,
			ms: Date.now() - t0,
			verdict: attempt.kind,
			reason: attempt.kind === "reject" ? attempt.guard : attempt.kind === "error" ? attempt.why : undefined,
			...(placeholderRepair ? { placeholder_repair: true } : {}),
			// The operator sees "rejected by the placeholders guard" and nothing else —
			// which marker was lost is the actual diagnostic, so it belongs in the row.
			...(attempt.kind === "reject" && attempt.guard === "placeholders" ? { placeholders_missing: attempt.missing, placeholders_dups: attempt.dups, rejected_raw: attempt.raw } : {}),
			in: source,
			out: attempt.kind === "text" ? attempt.text : undefined,
			// The finish reason, because without it the log cannot answer the first question
			// anyone asks about a bad delivery: cut off by the output cap ("length") or just
			// slow ("stop" with a big ms)? Asked 2026-12-14 about a fabricated one-line answer,
			// it could only be answered by re-running the case with a stopwatch.
			stop: attempt.kind === "text" ? attempt.stop ?? null : null,
			err: attempt.kind === "error" ? attempt.msg ?? null : null,
			// Formulate-mode metrics the falsification gate needs and nothing else
			// writes: which language shipped, how much it grew, whether class-A came
			// in with the draft (docs/06 R4/R7).
			...(guards.header
				? {
						mode: "formulate",
						lang: attempt.kind === "text" ? attempt.lang ?? null : null,
						ratio: attempt.kind === "text" ? ratioOf(attempt.text, source) : null,
						inherited_cjk: foreignScriptIn(guards.draft),
						verbatim: attempt.kind === "text" ? Number(verbatimShare(guards.draft, attempt.text).toFixed(2)) : null,
						// The paraphrase the other numbers cannot see: how many of the output's
						// own words the DRAFT already had (audit-gate M7).
						shared: attempt.kind === "text" ? sharedWordShare(guards.draft, attempt.text) : null,
						// What the reader was owed. The gate needs it to judge the delivered
						// language off the TEXT rather than off the model's own claim (M8) —
						// 62 of 318 qwen rows carried a claim nothing could parse.
						target: guards.targetName ?? null,
						// Auto mode has no target in code, so `target` alone leaves the gate
						// unable to tell English-owed from German-owed on every ordinary turn
						// (measured 2026-12-14: 0 of 169 rows judgeable). The QUESTION is what
						// the reader actually spoke, and it is what the prompt itself reads to
						// pick the language — so it is the honest fallback basis.
						q: typeof guards.question === "string" ? guards.question.slice(0, 400) : null,
						...(attempt.kind === "text" && attempt.typedDups?.length ? { dup_typed: attempt.typedDups } : {}),
					}
				: {}),
		});
		return attempt;
	}

	pi.registerCommand("translator", {
		description: "pi-translator: agent works in the working language, final answers delivered in the user's language. /translator [on|off|auto|<language name>]",
		handler: async (args: string, ctx: any) => {
			ensureSettings(ctx);
			const raw = args.trim();
			const a = raw.toLowerCase();
			if (a === "on") enabled = true;
			else if (a === "off") enabled = false;
			else if (a === "auto") {
				enabled = true;
				forced = null;

			} else if (a !== "status" && raw) {
				enabled = true;
				forced = targetName(raw);
				// A target we cannot name stays allowed — operator free text is the design —
				// but until proven otherwise it is a typo, and the two guards that compare
				// names stay off for it. Say that out loud rather than let the operator
				// conclude forced mode "does nothing" (review 2026-12-14).
				if (!knownLangName(canonicalLangName(forced))) {
					notify(ctx, `pi-translator: forcing "${forced}" — not a language I can name, so the language guards stay off`);
					dbg(`forced target "${forced}" is not a nameable language — wrongLanguage and the script relaxation stay off`);
				}
				// NO forced===working nulling here either — it existed only in this
				// handler and ensureSettings, and ensureSettings' copy was removed
				// (adversarial review 2026-12-11, MAJOR-1: `/translator English` silently
				// dropped to auto while settings target:English stayed forced — same
				// intent, opposite behaviour by entry point).
			}
			const appends = Object.keys(settings?.promptAppend ?? {});
			const translator = resolveTranslator(ctx);
			if (ctx.hasUI)
				ctx.ui.notify(
					`pi-translator: ${enabled ? (forced ? `forced → ${forced}` : "auto") : "OFF"} | working ${workingName()} | model ${modelOverride() ?? `agent (${translator ? translator.label : "n/a"})`} | appends ${appends.length ? appends.join(",") : "-"}`,
					"info",
				);
			dbg(`command /translator ${raw || "(status)"} → ${enabled ? (forced ? `forced ${forced}` : "auto") : "off"}`);
		},
	});

	// F4: the working-language original of the last delivered answer.
	pi.registerCommand("translator-original", {
		description: "Show the working-language original of the last translated answer",
		handler: async (_args: string, ctx: any) => {
			if (!lastOriginal) {
				if (ctx.hasUI) ctx.ui.notify("pi-translator: nothing translated yet in this session", "info");
				return;
			}
			if (ctx.hasUI) ctx.ui.notify(`pi-translator original:\n\n${lastOriginal}`, "info");
			else console.error(lastOriginal);
		},
	});

	pi.on("before_agent_start", async (event: any, ctx: any) => {
		// Only a real user prompt may redefine the delivery language. A run woken by
		// an injected custom message (delegation_result from the subagents extension)
		// starts with messageType "custom" and NO prompt, so assigning unconditionally
		// cleared lastUserPrompt and the reply guard below silently skipped
		// translation — the answer shipped in the working language.
		if (typeof event.prompt === "string" && event.prompt) lastUserPrompt = event.prompt;
		ensureSettings(ctx);
		const sections = event.systemPromptOptions?.sections;
		if (!sections) return;
		if (enabled) sections.pi_translator = workingGuideline(workingName());
		else delete sections.pi_translator;
	});

	pi.on("message_end", async (event: any, ctx: any) => {
		const msg = event.message;

		if (msg.role === "user") {
			ensureSettings(ctx);
			const text = typeof msg.content === "string" ? msg.content : (msg.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n\n");
			// A user message without human text (queued marker, empty steer) carries no
			// language evidence — resetting here would drop the verdict to "already
			// English" and ship the answer untranslated, the same class as the
			// before_agent_start bug fixed in 6a325a5.
			if (!text.trim()) return;
			// Reply payload QUESTION must track the LATEST user text, not just the
			// turn opener: a mid-turn German follow-up into an English-opening
			// turn would otherwise be answered in English, silently (review MEDIUM).
			lastUserPrompt = text;
			// F4 (docs/06): nothing else runs on a human turn. The request reaches the
			// model exactly as written and the delivery language is decided by the
			// formulation call itself — a pre-start call bought a gate that no longer
			// exists. Machine-triggered turns never get here: they carry no text.
			return;
		}

		if (msg.role !== "assistant") return;
		ensureSettings(ctx);
		if (!enabled) return;
		// Intermediate narration carries tool calls: never the final answer.
		if (msg.content.some((b: any) => b.type === "toolCall" || b.type === "toolUse")) return;
		const textBlocks = msg.content.filter((b: any) => b.type === "text");
		if (textBlocks.length === 0) return;
		const draft = textBlocks.map((b: any) => b.text).join("\n\n").trim();
		// Empty bubbles are an upstream generation bug, not ours to mask.
		if (!draft) return;
		// Never silent: this skip ships the answer in the working language. It also
		// has to land in the audit log — a skip that leaves no row makes the whole
		// delivery population unreadable (docs/06 R4).
		// No question and no remembered language = no evidence for a target. Deliver
		// as written, visibly, and never guess a language (docs/05 "Unknown ≠ English").
		if (!lastUserPrompt && !forced && !lastLang) {
			logLine({ dir: "reply", model: null, ms: 0, verdict: "skip", reason: "no-language-evidence", in: draft });
			dbg("reply: no question and no remembered language → delivering as written");
			return;
		}

		const translator = resolveTranslator(ctx);
		if (!translator) {
			notify(ctx, modelOverride() ? `translator model ${modelOverride()} not found — keeping working language` : "no current model available — keeping working language");
			return;
		}

		// Owner decision: every answer is formulated, same-language ones included,
		// so NONE would mean "the polisher did nothing" — rejectNone turns it into a
		// visible failure instead of a silent raw delivery.
		// "OK" is not evidence of a language: inferring the target from a one-word
		// question lets the model mirror the DRAFT instead. Below a few prose words
		// the target comes from the last delivered answer instead — stated, not guessed.
		const questionHasLanguage = proseOnly(lastUserPrompt).length >= 3;
		const target = forced ?? (questionHasLanguage ? null : lastLang);
		const systemPrompt = buildFormulatePrompt(renderAppend(settings?.promptAppend), target);
		const attempt = await translateWithRetry(ctx, translator, systemPrompt, draft, { question: lastUserPrompt, draft, spans: [], rejectNone: true, skipScript: forcedSkipsScriptGuard(forced, workingName()), skipDiffers: true, header: true, targetName: target }, "reply");
		if (failed(attempt)) {
			// pi is tearing the run down when its own signal aborts us: a warning about a
			// translation the user just cancelled is noise, the audit row is enough.
			if (!(attempt.kind === "error" && attempt.why === "aborted"))
				notify(ctx, `translation ${attempt.kind === "reject" ? `rejected by the ${attempt.guard} guard` : `failed (${attempt.why})`} (${translator.label}) — delivering original answer`);
			return;
		}
		if (attempt.kind === "none") {
			// Unreachable with rejectNone; kept so a future guard change cannot turn
			// "the polisher said NONE" back into a silent raw delivery.
			logLine({ dir: "reply", model: translator.label, ms: 0, verdict: "none", mode: "formulate", in: draft });
			notify(ctx, "formulation returned NONE — delivering the draft as written");
			return;
		}
		if (attempt.lang) lastLang = attempt.lang; // the fallback for question-less turns
		// A formulation identical to the draft is the weak-model signature (R7 M2).
		// Deliver the draft and log it — silently passing it off as formulated would
		// hide exactly the failure the owner's model decision has to be measured on.
		if (normText(attempt.text) === normText(draft)) {
			logLine({ dir: "reply", model: translator.label, ms: 0, verdict: "noop", mode: "formulate", lang: attempt.lang ?? null, in: draft, out: attempt.text });
			dbg("reply: formulation changed nothing (polisher did nothing)");
			return;
		}
		lastOriginal = draft;
		dbg(`reply formulated (${target ?? "inferred from question"} via ${translator.label}, ${draft.length} → ${attempt.text.length} chars)`);
		// F1: the English draft stays reachable as metadata; `context` hands it
		// back to the model on every later call.
		return {
			message: {
				...msg,
				content: replaceText(msg.content, attempt.text),
				[META_KEY]: { original: draft } satisfies TranslatorMeta,
			},
		};
	});

	// F1: before every LLM call the model gets working-language originals —
	// the transcript keeps the user-language deliveries. Runs regardless of
	// `enabled`: the invariant belongs to the data, not the toggle.
	pi.on("context", async (event: any, ctx: any) => {
		ensureSettings(ctx);
		let restored = 0;
		let out = event.messages;
		for (let i = 0; i < event.messages.length; i++) {
			const msg = event.messages[i];
			const meta: TranslatorMeta | undefined = msg?.[META_KEY];
			// Only assistant messages carry a restore: the user side reads the original
			// since F3, and summaries are handled below.
			if (!meta || msg.role !== "assistant") continue;
			let content: any = undefined;
			if (typeof meta.original === "string" && Array.isArray(msg.content)) content = replaceText(msg.content, meta.original);
			if (content === undefined) continue;
			if (out === event.messages) out = [...event.messages]; // copy-on-write; never mutate the session objects
			out[i] = { ...msg, content };
			restored++;
		}
		// Compaction and branch summaries are the one text pi builds from the STORED
		// (user-language) deliveries: the summarizer never runs through pi's
		// transformContext, so the model's context would keep growing target-language
		// text — the exact long-context regime this extension exists to keep out. Hand
		// the model a working-language summary instead. Keyed by a text digest, not by
		// object identity: pi hands handlers a clone of the messages every request, so
		// identity would re-translate the same summary on every single call.
		for (let i = 0; i < out.length; i++) {
			const msg = out[i];
			if (msg?.role !== "compactionSummary" && msg?.role !== "branchSummary") continue;
			const src = typeof msg.summary === "string" ? msg.summary : "";
			if (!src.trim()) continue;
			const key = `${src.length}\u0000${src.slice(0, 60)}\u0000${src.slice(-40)}`;
			let working = summaryCache.get(key);
			if (working === undefined) {
				const translator = resolveTranslator(ctx);
				if (!translator) continue;
				const attempt = await translateWithRetry(ctx, translator, buildPromptTranslatePrompt(workingName()), src, { question: src, draft: src, spans: [], rejectNone: false, extraAllowed: workingName(), skipDiffers: true }, "summary");
				working = attempt.kind === "text" ? attempt.text : null;
				if (summaryCache.size > 8) summaryCache.clear();
				summaryCache.set(key, working);
				dbg(working ? `summary → ${workingName()} for the model (${src.length} → ${working.length} chars)` : `summary kept as-is (${attempt.kind})`);
			}
			if (!working) continue;
			if (out === event.messages) out = [...event.messages]; // copy-on-write; never mutate the session objects
			out[i] = { ...msg, summary: working };
			restored++;
		}
		if (restored > 0) dbg(`context: ${restored} message(s) restored to working language for the model`);
		if (enabled) out = withReminder(out, workingName());
		if (out !== event.messages) return { messages: out };
	});
}
