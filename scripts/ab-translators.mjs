// A/B two or more translator models through the REAL extension: real pi in rpc
// mode, same cases, same worker model, one audit log per arm. This is the vehicle
// the model decision and every guard claim are measured with — the unit suites say
// what the code does, this says what users get.
//
//   node scripts/ab-translators.mjs <ext.ts> <outDir> <cases.json> <arm>=<provider/modelId> ...
//   node scripts/ab-translators.mjs ./pi-translator.ts run4 cases.json qwen=gpustack/qwen3.8-flash-next
//   PT_REPEATS=3 PT_BIN=/home/me/.local/bin/pi node scripts/ab-translators.mjs ...
//
// Read the result with scripts/ab-report.py, which grades every arm against the
// worker draft of the SAME arm (each arm regenerates its own draft — comparing one
// arm's draft to another's output invented defects on 2026-12-11).
//
// `--no-extensions` is not cosmetic: the box installs this same extension as a
// package, and loading both copies translates every message twice. `-e` is the
// only copy that may load. If a case produces no audit row, first try
// PT_NO_TOOLS=0: an endpoint that rejects an empty `tools` array 400s the turn and
// the extension never sees an answer to translate.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [ext, outDir, casesFile, ...arms] = process.argv.slice(2);
if (!ext || !outDir || !casesFile || !arms.length) {
	console.log("usage: node scripts/ab-translators.mjs <ext.ts> <outDir> <cases.json> <arm>=<provider/modelId> ...");
	process.exit(2);
}
// resolve(): the child runs with cwd=outDir, so a relative log path landed in
// outDir/outDir/<arm>.jsonl and the arm looked like it had translated nothing.
const cases = JSON.parse(readFileSync(casesFile, "utf-8"));
const repeats = Number(process.env.PT_REPEATS ?? 1);
const caseWaitS = Number(process.env.PT_CASE_TIMEOUT_S ?? 120);
const bin = process.env.PT_BIN ?? "pi";
mkdirSync(outDir, { recursive: true });

async function runArm(name, model) {
	const log = resolve(outDir, `${name}.jsonl`);
	const child = spawn(
		bin,
		[
			"--mode", "rpc", "--approve",
			...(process.env.PT_NO_TOOLS === "0" ? [] : ["--no-tools"]),
			"--no-mcp", "--no-session", "--no-extensions",
			...(process.env.PI_EXTRA_JSON ? JSON.parse(process.env.PI_EXTRA_JSON) : []),
			"-e", resolve(ext), // absolute: the child must not resolve it against its own cwd
		],
		{
			shell: true, stdio: ["pipe", "pipe", "ignore"], cwd: process.cwd(),
			env: { ...process.env, PI_TRANSLATOR_MODEL: model, PI_TRANSLATOR_LOG: log, PI_TRANSLATOR_DEBUG: "1" },
		},
	);
	// An arm that produces no rows is the question people ask an hour later; pi's
	// stderr on the child's own file answers it without reproducing the run.
	child.stderr.on("data", (b) => appendFileSync(join(outDir, `${name}.err.txt`), b));
	const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
	let agentSettled = 0;
	child.stdout.on("data", (b) => {
		for (const l of b.toString().split("\n")) {
			if (!l.trim()) continue;
			let d;
			try { d = JSON.parse(l); } catch { continue; }
			if (d.type === "agent_settled") agentSettled++;
		}
	});
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	await sleep(7000); // pi's own startup + extension load
	let done = 0;
	for (let rep = 0; rep < repeats; rep++) {
		for (const [i, c] of cases.entries()) {
			const before = agentSettled;
			send({ id: `r${rep}c${i}`, type: "prompt", message: c.prompt });
			for (let w = 0; w < caseWaitS && agentSettled === before; w++) await sleep(1000);
			done++;
			console.log(`[${name}] ${done}/${cases.length * repeats} (${c.name}${repeats > 1 ? ` rep ${rep + 1}` : ""})${agentSettled === before ? " — TIMEOUT, no agent_settled" : ""}`);
		}
	}
	await sleep(2000); // the delivery translation lands after agent_settled
	child.stdin.end();
	child.kill("SIGTERM");
	return log;
}

const runs = await Promise.all(arms.map((a) => { const [n, m] = a.split("="); return runArm(n, m); }));
console.log("LOGS", runs.join(" "));
writeFileSync(join(outDir, "arms.json"), JSON.stringify(arms.map((a) => { const [n, m] = a.split("="); return { arm: n, model: m, repeats, cases: cases.length }; }), null, 1));
