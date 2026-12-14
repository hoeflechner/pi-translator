#!/usr/bin/env node
/** Hand-computed expectations for the gate (docs/06 R7: "run it on a fixture log
 *  with hand-computed expected values"). node scripts/audit-gate.test.mjs */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { gate } from "./audit-gate.mjs";

const row = (o) => ({ ts: "2026-10-24T12:00:00Z", dir: "reply", mode: "formulate", model: "sharc/worker", ms: 1000, lang: "German", ...o });
const many = (n, o) => Array.from({ length: n }, () => row(o));

// 100 calls: 50 clean, 10 class-A introduced, 10 class-A inherited, 20 noop, 10 reject.
// A Japanese answer is excluded from M1 by language, and the 5 skip rows must not
// count as calls at all.
const rows = [
	...many(50, { verdict: "text", out: "Sauberes Deutsch.", ratio: 1.2, verbatim: 0.3 }),
	...many(10, { verdict: "text", out: "Deutsch mit 漢字 drin.", ratio: 1.2 }),
	...many(10, { verdict: "text", out: "日本語混じり aus dem draft.", ratio: 1.2, inherited_cjk: true }),
	...many(1, { verdict: "text", out: "日本語の答え。", ratio: 1.2, lang: "Japanese" }),
	...many(20, { verdict: "noop", out: "wie der draft", ratio: 1.0 }),
	...many(10, { verdict: "reject", guard: "length" }),
	...many(5, { verdict: "skip", reason: "no-language-evidence" }),
];

const [m] = gate(rows);
assert.equal(m.model, "sharc/worker");
assert.equal(m.calls, 101, "5 skip rows are not calls; the Japanese answer is");
assert.equal(m.M1, 10 / 60, "class-A share over delivered non-inherited Latin rows only");
assert.equal(m.M2, 20 / 101, "20 of 101 calls did nothing");
assert.equal(m.M3, 10 / 101, "10 of 101 calls were rejected");
assert.equal(m.M4, 1000, "flat ms → p90 is that value");
assert.equal(m.M5, 1.2, "median of a constant");
assert.equal(m.M6, 0.3, "30% of draft sentences copied verbatim");
assert.equal(m.langNull, 0);
assert.deepEqual(m.status, { M1: "FALSIFIED", M2: "ok", M3: "ok", M4: "ok", M5: "ok", M6: "info", M7: "n/a", M8: "n/a" });
assert.equal(m.falsified, true);

// A clean population holds, and the two watch thresholds are reachable.
const clean = gate([...many(100, { verdict: "text", out: "Sauberes Deutsch.", ratio: 1.1, verbatim: 0.2 })])[0];
assert.deepEqual(clean.status, { M1: "ok", M2: "ok", M3: "ok", M4: "ok", M5: "ok", M6: "info", M7: "n/a", M8: "n/a" });
assert.equal(clean.falsified, false);
const padded = gate([...many(100, { verdict: "text", out: "x", ratio: 1.9 })])[0];
assert.equal(padded.status.M5, "watch", "filler growth is visible before it is fatal");
const sleepy = gate([...many(100, { verdict: "text", out: "x", ms: 61_000 })])[0];
assert.equal(sleepy.status.M4, "FALSIFIED", "a polisher slower than the tail it replaces fails the bet");
const chatty = gate([...many(100, { verdict: "noop" })])[0];
assert.equal(chatty.status.M2, "FALSIFIED", "a polisher that never polishes fails the bet");
const dirty = gate([...many(100, { verdict: "text", out: "漢字" })])[0];
assert.equal(dirty.status.M1, "FALSIFIED");
const copier = gate([...many(100, { verdict: "text", out: "x", verbatim: 0.92 })])[0];
assert.equal(copier.status.M6, "info", "copy rate is reported, never falsified (owner: re-using a sentence is fine)");

// M7, the class the hot path may not decide: the reader was owed a FOREIGN language and
// got the working language back with the draft's own words still in it. Every premise is
// read off the TEXT — the target we owed, the draft, the answer — because the model's own
// header claim is not evidence: 62 of 318 rows in the 2026-12-11 soak carried a claim
// nothing could parse, and the four English-question cases made the old claim-based metric
// report "FALSIFIED 31.6%" on correct output. Rewritten 2026-12-14 (review MAJOR-2).
const EN_DRAFT = "The mutex guards shared state and blocks the caller until it is released.";
const DE_ANSWER = "Der Mutex schützt gemeinsamen Zustand und blockiert den Aufrufer bis zur Freigabe.";
const copied = gate(many(100, { verdict: "text", in: EN_DRAFT, out: "The mutex guards shared state and blocks the caller.", lang: "English", shared: 0.72, target: "German" }));
assert.equal(copied[0].M7, 1, "English for a German-owed reader, keeping the draft's words, is the defect");
assert.equal(copied[0].status.M7, "FALSIFIED", "and a population of them is a verdict on the model");
const translated = gate(many(100, { verdict: "text", in: EN_DRAFT, out: DE_ANSWER, lang: "German", shared: 0.11, target: "German" }));
assert.equal(translated[0].M7, 0, "a real translation shares almost no words and judges as the target language");
assert.equal(translated[0].status.M7, "ok");
assert.equal(gate(many(100, { verdict: "text", in: EN_DRAFT, out: "The mutex guards shared state and blocks the caller.", lang: "English", shared: 0.95, target: "English" }))[0].status.M7, "n/a", "an English-owed turn keeping English is correct output — nothing was owed, so nothing is judgeable (the artifact that falsified the gate on 2026-12-11)");
assert.equal(gate(many(100, { verdict: "text", in: EN_DRAFT, out: "The mutex guards shared state and blocks the caller.", lang: "English", shared: 0.95 }))[0].status.M7, "n/a", "a corpus whose rows carry no target cannot answer the question — n/a, never a pass");
assert.equal(gate(many(100, { verdict: "text", in: "You're welcome!", out: "You're welcome!", lang: "English", shared: 1, target: "German" }))[0].status.M7, "n/a", "a two-word draft keeps its own words by construction and is not evidence (12 of the 89 gemma hits were one such reply)");
assert.equal(gate(many(100, { verdict: "text", in: DE_ANSWER, out: "Der Mutex schützt gemeinsamen Zustand und blockiert den Aufrufer.", lang: "German", shared: 0.9, target: "English" }), "German")[0].status.M7, "FALSIFIED", "--working names the working language; German is then the copy, not the target");
// M8: the same text judgment against the target, reported and never judged — it exists
// for the rows no claim describes, so it must not be able to falsify a model decision.
const badge = gate(many(20, { verdict: "text", in: EN_DRAFT, out: DE_ANSWER, lang: "English", shared: 0.1, target: "English" }));
assert.ok(badge[0].M8 > 0, "an answer judged German under a forced English target is visible even when the header claims English");
assert.equal(badge[0].status.M8, "info", "and it can never falsify the model decision by itself");
assert.equal(copier.falsified, false);

// The question is the basis when no target was ever resolved — which is every ordinary
// auto-mode turn. Without it the gate judged 0 of 169 rows in the 2026-12-14 quote batch,
// because `target` is null whenever the reader's language is inferred, not forced.
const autoRow = { verdict: "text", in: EN_DRAFT, out: "The mutex guards shared state and blocks the caller.", lang: "English", shared: 0.72, q: "Warum blockiert ein Mutex den Aufrufer, wenn er ihn schützt?" };
assert.equal(gate(many(100, autoRow))[0].status.M7, "FALSIFIED", "a German question answered in working-language English that kept the draft's words is judgeable with no target field");
assert.equal(gate(many(100, { ...autoRow, out: DE_ANSWER, shared: 0.11 }))[0].M7, 0, "the same question answered in German is not a copy");
assert.equal(gate(many(100, { ...autoRow, q: "Why does a mutex block the caller that already holds it?" }))[0].M7, null, "an English question under an English worker owes nothing — n/a, not a clean 0%");
// Under the floor the shares print but are not verdicts — thin data must never
// falsify a model on 5 turns.
const thin = gate([...many(5, { verdict: "noop" })])[0];
assert.equal(thin.calls, 5);
assert.equal(thin.status.M2, "thin", "too few calls to judge");
assert.equal(thin.falsified, false);

// Two worker labels are measured separately — the gate is per model, not global.
const both = gate([...many(100, { verdict: "text", out: "x" }), ...many(100, { verdict: "text", out: "漢字", model: "local/smart" })]);
assert.equal(both.length, 2);
assert.equal(both.find((x) => x.model === "sharc/worker").falsified, false);
assert.equal(both.find((x) => x.model === "local/smart").falsified, true);

// Rows from the pre-F4 versions (no mode field) are not evidence about this design.
assert.equal(gate([{ dir: "reply", verdict: "text", model: "m", out: "漢字" }]).length, 0, "translate-era rows ignored");
assert.equal(gate([{ dir: "prompt", mode: "formulate", verdict: "text", model: "m" }]).length, 0, "wrong direction ignored");

// --rev splits the population by the installed code that wrote the row. Without
// it, a prompt or thinking-level change is averaged with the rows from before it
// and the number means neither variant.
const clip = "/tmp/pt-gate-rev-fixture.jsonl";
// rev a = 100 clean rows, rev b = 100 rows with CJK introduced. The gate exits 1
// when it falsifies, so the exit code is itself an assertion here.
writeFileSync(clip, [...many(100, { verdict: "text", out: "x", rev: "aaaaaaa" }), ...many(100, { verdict: "text", out: "漢字", rev: "bbbbbbb" })].map((r) => JSON.stringify(r)).join("\n") + "\n");
const cli = (extra) => {
	try {
		return { code: 0, out: execFileSync(process.execPath, ["scripts/audit-gate.mjs", clip, ...extra], { encoding: "utf8" }) };
	} catch (e) {
		return { code: e.status, out: String(e.stdout) };
	}
};
assert.match(cli([]).out, /\(200 calls/, "without --rev both installed versions are counted");
assert.match(cli([]).out, /FALSIFIED/, "and the bad half poisons the merged number");
const a = cli(["--rev", "aaaaaaa"]);
assert.equal(a.code, 0, "the clean version alone does not falsify");
assert.match(a.out, /\(100 calls/, "--rev counts one installed version only");
const b = cli(["--rev", "bbbbbbb"]);
assert.equal(b.code, 1, "the bad version alone still falsifies");
assert.match(b.out, /\(100 calls/, "its rows are its own, not the other rev's");
assert.match(cli(["--rev", "ccccccc"]).out, /nothing measured/, "an unknown rev says so instead of reporting 0%");
// One design variant can span several revs (a gate-only commit changes no polish
// path) — splitting per rev would leave two populations too thin to judge.
assert.match(cli(["--rev", "aaaaaaa,bbbbbbb"]).out, /\(200 calls/, "--rev takes a list: one variant, several builds");

// Latency is a share too: one slow call is not a p90. A single 168.5 s row must
// read "thin", and only a full population may falsify the model decision.
const oneSlow = gate([row({ verdict: "text", out: "x", ms: 168_513, model: "local/smart" })]);
assert.equal(oneSlow[0].status.M4, "thin", "one observation has no p90");
assert.equal(oneSlow[0].falsified, false, "and must not reopen the model decision");
const manySlow = gate(many(100, { verdict: "text", out: "x", ms: 168_513, model: "local/smart" }));
assert.equal(manySlow[0].status.M4, "FALSIFIED", "a hundred of them is a verdict");
assert.equal(manySlow[0].falsified, true);

console.log("audit-gate.test.mjs: all assertions passed");
