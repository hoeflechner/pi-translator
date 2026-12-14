// Byte-identity check for the quote rule (formulate prompt: blockquotes, log lines
// and quoted utterances are content to reproduce, not to render). Read-only.
//   node scripts/quote-check.mjs <arm.jsonl> <cases.json>
// Cases carry a `fingerprint` (regex) to pick their rows by CONTENT — sequence
// attribution breaks when transport retries or noops duplicate or shift rows — and
// `must_preserve` strings. A delivered row (verdict text) whose DRAFT contained the
// string byte-identically must still contain it in the output. A string the worker
// never put into the draft is the worker's miss, not the translator's — counted
// separately, never as a defect of the quote rule.
import { readFileSync } from "node:fs";

const [log, casesFile] = process.argv.slice(2);
if (!log || !casesFile) {
	console.log("usage: node scripts/quote-check.mjs <arm.jsonl> <cases.json>");
	process.exit(2);
}
const declared = JSON.parse(readFileSync(casesFile, "utf8")).filter((c) => c.must_preserve?.length);
if (!declared.length) {
	// Not the same thing as inspecting nothing and calling it clean: a corpus of ordinary
	// questions (corpus/real-cases.json, harvested 2026-12-14) asks for nothing verbatim,
	// so there is no verdict to give. Stated as n/a and 0, so it can be run over any corpus;
	// the case below, where the corpus DOES ask and we still inspect nothing, stays fatal.
	console.log(`quote-check: n/a — no case in ${casesFile} declares must_preserve (nothing verbatim was asked for; this is not a pass)`);
	process.exit(0);
}
const cases = declared.filter((c) => c.fingerprint);
if (!cases.length) {
	// Measured 2026-12-14: `scripts/quotes-only.json` — the file added to prove the
	// masking works — carried `must_preserve` on all three cases and `fingerprint` on
	// none, so this filter dropped every one of them, the run printed all zeros and
	// exited 0. A gate that inspects nothing must not be able to pass.
	console.log(`quote-check: NO CASE IN ${casesFile} HAS BOTH must_preserve AND fingerprint — nothing was inspected`);
	process.exit(2);
}
const rows = readFileSync(log, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const calls = rows.filter((r) => r.dir === "reply" && r.mode === "formulate");
let kept = 0, mangled = 0, absent = 0, notDelivered = 0, rowsMatched = 0;
for (const c of cases) {
	const fp = new RegExp(c.fingerprint, "i");
	for (const r of calls) {
		if (!fp.test(r.in ?? "") && !fp.test(r.out ?? "")) continue;
		rowsMatched++;
		for (const s of c.must_preserve) {
			if (r.verdict !== "text") { notDelivered++; continue; }
			if (!(r.in ?? "").includes(s)) absent++;
			else if ((r.out ?? "").includes(s)) kept++;
			else {
				mangled++;
				console.log(`  MANGLED [${c.name}] draft had, output lost: ${JSON.stringify(s)}`);
				console.log(`    out: ${JSON.stringify((r.out ?? "").slice(0, 160))}`);
			}
		}
	}
}
console.log(`quote-check ${log.split("/").pop()}: rowsMatched=${rowsMatched} kept=${kept} mangled=${mangled} not-in-draft(worker-miss)=${absent} not-delivered=${notDelivered}`);
if (!rowsMatched) {
	console.log("  FAIL: no row matched any case fingerprint — this corpus does not contain the quote cases the check claims to grade");
	process.exit(1);
}
if (!kept && !mangled) {
	console.log("  FAIL: no delivered row ever carried one of its own draft's must_preserve strings — the quote rule was never measured");
	process.exit(1);
}
process.exit(mangled ? 1 : 0);
