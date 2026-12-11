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
const cases = JSON.parse(readFileSync(casesFile, "utf8")).filter((c) => c.must_preserve?.length && c.fingerprint);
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
process.exit(mangled ? 1 : 0);
