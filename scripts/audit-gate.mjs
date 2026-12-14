#!/usr/bin/env node
/**
 * Falsification gate for the owner's bet "the agent's own model is a good enough
 * polisher" (docs/06 R7). Reads the audit log, prints M1-M5 per worker label,
 * exits 1 when any metric is FALSIFIED.
 *
 *   node scripts/audit-gate.mjs [/data/bernhard/.pi/pi-translator.jsonl] [--since 2026-10-24] [--rev d85159d]
 *
 * R7 defined these over the F2 `dir:"polish"` population. F4 has one call per
 * answer, so the population is `dir:"reply"` rows with `mode:"formulate"`,
 * minus `verdict:"skip"` (no call happened, so it is not evidence about the
 * model). Everything else is R7 as written.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const THRESH = {
	classA: { watch: 0.02, fail: 0.05 }, // >5%: no better than the worker's own German (01 §4: 10-24% corrupted)
	noop: { fail: 0.3 }, // >30%: the polisher is doing nothing — the weak-model signature
	paraphrase: { watch: 0.03, fail: 0.1 }, // M7: delivered in the working language while keeping the DRAFT's own words
	failed: { fail: 0.15 }, // >15%: the guards are fighting the model
	p90ms: { fail: 60_000 }, // the reply p90 it replaces was 72.1s (01 §8) — the bet must be cheaper
	ratio: { watch: 1.5 }, // median prose growth: manufactured filler creeping in

};
const MIN_CALLS = 100; // R7: below this the shares are noise, not a verdict
const CLASS_A = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// A class-A character in a legitimately CJK answer is not a defect.
const CJK_LANG = /chinese|cantonese|japanese|korean|mandarin/i;

/* ---------- offline language judgment: MEASUREMENT ONLY, never a guard ----------
 * The extension refuses to guess a language from a word table in the hot path, and it
 * is right to: a wrong guess there throws away a good answer. A gate that only reports
 * a share can afford the heuristic a guard may not. It exists because M7 was reading
 * the model's own header claim, and 62 of 318 qwen rows carried a claim nothing could
 * parse (`Deutsch`, `Python`, `None`) — invisible to the guard and to the gate alike. */
const MARKERS = {
	english: ["the", "and", "of", "to", "is", "in", "you", "it", "that", "for", "with", "are", "not", "this", "your"],
	german: ["und", "ist", "der", "die", "das", "nicht", "mit", "auf", "wenn", "sie", "ein", "eine", "für", "werden", "aber"],
	french: ["le", "les", "et", "des", "une", "pas", "vous", "est", "avec", "pour", "dans", "que"],
	spanish: ["el", "la", "los", "las", "que", "una", "no", "es", "con", "por", "para", "está"],
	italian: ["il", "la", "che", "non", "per", "con", "sono", "questo", "come", "ma", "gli", "un"],
};
const LANG_ALIAS = { english: "english", englisch: "english", german: "german", deutsch: "german", french: "french", "français": "french", franzoesisch: "french", spanish: "spanish", español: "spanish", spanisch: "spanish", italian: "italian", italiano: "italian", italienisch: "italian" };
const proseWords = (s) => String(s ?? "").replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ").replace(/https?:\/\/\S+/g, " ").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
function judgeLang(s) {
	const words = new Set(proseWords(s));
	let best = null, bestN = 0, second = 0;
	for (const [lang, marks] of Object.entries(MARKERS)) {
		const n = marks.reduce((a, m) => a + (words.has(m) ? 1 : 0), 0);
		if (n > bestN) { second = bestN; best = lang; bestN = n; } else if (n > second) second = n;
	}
	// two hits and a margin: one shared word ("de", "un") must not name a language
	return bestN >= 2 && bestN > second ? best : null;
}
const targetKey = (t) => LANG_ALIAS[String(t ?? "").trim().toLowerCase()] ?? null;
/** What the reader was owed: the forced/sticky target when the extension had one, and
 *  otherwise the language of the QUESTION — auto mode has no target in code, and the
 *  question is what the prompt itself reads to choose the answer language. Without the
 *  fallback the gate could not judge a single ordinary auto-mode turn (measured 2026-12-14:
 *  0 of 169 rows judgeable, M7 and M8 both n/a on a corpus that was full of them). */
const owedKey = (r) => targetKey(r.target) ?? judgeLang(r.q);
/** A row M7 may judge at all: a nameable FOREIGN target (an English-owed turn keeping
 *  its English is correct output), a working-language draft, enough words to mean
 *  something. Built once so M7 and its denominator can never drift apart. */
const m7EligibleFor = (working) => (r) => {
	const t = owedKey(r);
	return !!t && t !== working && judgeLang(r.in) === working && proseWords(r.in).length >= MIN_DRAFT_WORDS;
};
// A two-word draft ("You're welcome!") keeps 100% of its own words by construction and
// would otherwise be M7 evidence from a corpus artifact (measured: 12 of the 89 gemma
// M7 hits were that one draft). 8 prose words is the floor differsFromSource uses.
const MIN_DRAFT_WORDS = 8;

export function gate(rows, working = "English") {
	const w = working.toLowerCase();
	const m7Eligible = m7EligibleFor(w);
	const byModel = new Map();
	for (const r of rows) {
		if (r.dir !== "reply" || r.mode !== "formulate" || r.verdict === "skip") continue;
		if (!byModel.has(r.model ?? "unknown")) byModel.set(r.model ?? "unknown", []);
		byModel.get(r.model ?? "unknown").push(r);
	}
	const out = [];
	for (const [model, rs] of byModel) {
		const delivered = rs.filter((r) => r.verdict === "text");
		const latin = delivered.filter((r) => !r.inherited_cjk && !CJK_LANG.test(r.lang ?? ""));
		const p90 = percentile(rs.map((r) => r.ms).filter((m) => typeof m === "number"), 0.9);
		const ratios = delivered.filter((r) => typeof r.ratio === "number").map((r) => r.ratio).sort((a, b) => a - b);
		const m = {
			model,
			calls: rs.length,
			M1: latin.length ? latin.filter((r) => CLASS_A.test(r.out ?? "")).length / latin.length : null,
			M2: rs.length ? rs.filter((r) => r.verdict === "noop").length / rs.length : null,
			M3: rs.length ? rs.filter((r) => r.verdict === "reject" || r.verdict === "error" || r.verdict === "none").length / rs.length : null,
			M4: p90,
			M5: ratios.length ? median(ratios) : null,
			M6: (() => { const v = delivered.map((r) => r.verbatim).filter((x) => typeof x === "number"); return v.length ? Number((v.reduce((a, b) => a + b, 0) / v.length).toFixed(3)) : null; })(),
			// Delivered rows whose target language never got parsed — M1 and M2
			// silently shrink without this being visible.
			langNull: delivered.filter((r) => !r.lang).length,
			// M7, the class no hot-path guard may decide: the reader was owed a FOREIGN
			// language and got working-language text back with most of the draft's own words
			// still in it. Three things must all hold, and the corpus has to be able to say
			// all three: the target is nameable and foreign (an English-owed turn keeping its
			// English is correct output, not a defect — the mistake this metric made until
			// 2026-12-14, which is why "FALSIFIED 14.9% / 31.6%" was never evidence), the draft
			// is in the working language with enough words to mean something, and the shipped
			// text judges working-language AND keeps ≥60% of the draft's words. Rows the
			// judgment cannot reach are neither numerator nor denominator; a corpus that cannot
			// answer the question reports n/a, not a clean 0%.
			M7: (() => {
				const owed = delivered.filter(m7Eligible);
				return owed.length ? owed.filter((r) => judgeLang(r.out) === w && typeof r.shared === "number" && r.shared >= 0.6).length / owed.length : null;
			})(),
			// M8, reported only: the delivered text judged off its own bytes against the
			// target we owed the reader. It exists for the rows no claim can describe — it
			// must never falsify anything, because the same word-table guess is the failure
			// mode the extension refuses in the hot path.
			M8: (() => {
				const judgeable = delivered.filter((r) => owedKey(r) && judgeLang(r.out));
				return judgeable.length ? judgeable.filter((r) => judgeLang(r.out) !== owedKey(r)).length / judgeable.length : null;
			})(),
			m8Base: delivered.filter((r) => owedKey(r) && judgeLang(r.out)).length,
			m7Base: delivered.filter(m7Eligible).length,
		};
		const thin = rs.length < MIN_CALLS;
		m.status = {
			M1: share(m.M1, THRESH.classA, thin),
			M2: share(m.M2, THRESH.noop, thin),
			M3: share(m.M3, THRESH.failed, thin),
			// A single observation has no p90 — one slow call must not reopen the model
			// decision (field: one 168.5 s local/smart row declared a population of one
			// FALSIFIED while every share metric next to it correctly said "thin").
			M4: m.M4 === null ? "n/a" : thin ? "thin" : m.M4 > THRESH.p90ms.fail ? "FALSIFIED" : "ok",
			M5: m.M5 === null ? "n/a" : thin ? "thin" : m.M5 > THRESH.ratio.watch ? "watch" : "ok",
			// Reported, never judged: the owner decided a re-used sentence is not a
			// defect, so a copy rate above some line must not falsify anything. It stays
			// because "did the polisher reword at all" is invisible in ratio.
			M6: m.M6 === null ? "n/a" : "info",
			M7: share(m.M7, THRESH.paraphrase, thin),
			M8: m.M8 === null ? "n/a" : "info",
		};
		m.falsified = Object.values(m.status).includes("FALSIFIED");
		out.push(m);
	}
	return out;
}

const share = (v, t, thin) => (v === null ? "n/a" : thin ? "thin" : v > t.fail ? "FALSIFIED" : t.watch !== undefined && v > t.watch ? "watch" : "ok");
const median = (a) => (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2);
function percentile(a, p) {
	if (!a.length) return null;
	const s = [...a].sort((x, y) => x - y);
	return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
}

// pathToFileURL, not a string template: `file://${process.argv[1]}` never matches on
// Windows (`C:\path` vs `file:///C:/path`), which left the CLI — and the part of
// audit-gate.test.mjs that drives it — silently dead on that host.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const args = process.argv.slice(2);
	// Two value flags; a helper, because picking a flag's value out of argv by
	// indexOf is exactly how the file argument would silently become "2026-11-01".
	const val = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
	const since = val("--since") ? Date.parse(val("--since")) : 0;
	const rev = val("--rev"); // compare prompt/code variants: the rev field is in every row
	// Comma-separated: a commit that touches only the gate or the docs produces a
	// new rev with an identical polish path, and splitting it off would fragment
	// one design variant into two populations that are each too thin to judge.
	const revs = rev ? rev.split(",").map((s) => s.trim()).filter(Boolean) : null;
	const flagvals = [val("--since"), val("--rev")].filter((v) => v !== undefined);
	const file = args.find((a) => !a.startsWith("--") && !flagvals.includes(a)) ?? "/data/bernhard/.pi/pi-translator.jsonl";
	const rows = readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null;
			}
		})
		.filter((r) => r && (!since || Date.parse(r.ts) >= since) && (!revs || revs.includes(String(r.rev))));
	const working = val("--working") ?? "English";
	const res = gate(rows, working);
	if (!res.length) {
		console.log(`no formulate-mode reply rows in ${file} — nothing measured (pre-F4 log, or the host was never restarted)`);
		process.exit(0);
	}
	const pct = (v) => (v === null ? "  —  " : `${(v * 100).toFixed(1)}%`);
	for (const m of res) {
		console.log(`\n${m.model}  (${m.calls} calls, ${m.langNull} delivered without a parsed language)`);
		console.log(`  M1 class-A introduced  ${pct(m.M1).padStart(6)}  ${m.status.M1}   (fail >${THRESH.classA.fail * 100}%, watch >${THRESH.classA.watch * 100}%)`);
		console.log(`  M2 noop (did nothing)  ${pct(m.M2).padStart(6)}  ${m.status.M2}   (fail >${THRESH.noop.fail * 100}%)`);
		console.log(`  M3 reject/error/none   ${pct(m.M3).padStart(6)}  ${m.status.M3}   (fail >${THRESH.failed.fail * 100}%)`);
		console.log(`  M4 latency p90         ${m.M4 === null ? "  —  " : `${(m.M4 / 1000).toFixed(1)}s`}  ${m.status.M4}   (fail >${THRESH.p90ms.fail / 1000}s)`);
		console.log(`  M5 median ratio        ${m.M5 === null ? "  —  " : m.M5.toFixed(2)}   ${m.status.M5}   (watch >${THRESH.ratio.watch})`);
		console.log(`  M6 verbatim copied     ${pct(m.M6).padStart(6)}  ${m.status.M6}   (reported, not judged)`);
		console.log(`  M7 working-lang copy   ${pct(m.M7).padStart(6)}  ${m.status.M7}   (fail >${THRESH.paraphrase.fail * 100}%, watch >${THRESH.paraphrase.watch * 100}%; owed a foreign target, draft in ${working}, ≥${MIN_DRAFT_WORDS} words — ${m.m7Base} rows judgeable${m.m7Base ? "" : ", none: these rows cannot tell English-owed from German-owed, so this is not a verdict"})`);
		console.log(`  M8 delivered ≠ target  ${pct(m.M8).padStart(6)}  ${m.status.M8}   (reported, not judged; judged off the text, ${m.m8Base} rows say what was owed)`);
		if (m.calls < MIN_CALLS) console.log(`  ⚠ under ${MIN_CALLS} calls — shares are reported but not verdicts ("thin")`);
	}
	const bad = res.filter((m) => m.falsified);
	console.log(bad.length ? `\nFALSIFIED on: ${bad.map((m) => m.model).join(", ")} — the polisher model decision is open again (docs/06)` : "\nGate holds on the measured population.");
	process.exit(bad.length ? 1 : 0);
}
