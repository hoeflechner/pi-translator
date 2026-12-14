// Translator-model comparison on identical input, through the REAL extension factory.
//
//   node scripts/ab-models.mjs <ext.ts> <outDir> <drafts.jsonl> <arm>=<provider/modelId> ...
//   PT_LIMIT=40 node scripts/ab-models.mjs ./pi-translator.ts run5 corpus/real-drafts.jsonl \
//       qwen=gpustack/qwen3.8-flash-next gemma=gpustack/gemma-4-26b-a4b-it \
//       nemotron=siemens/nemotron-3-ultra-550b-a55b deepseek=siemens/deepseek-v4.1-flash
//
// Why a second rig when scripts/ab-translators.mjs exists: that one drives real pi, so
// every arm runs its own agent turn and writes its OWN draft. Good for "what does the
// user get"; useless for "which model polishes better", where the input has to be fixed
// or the arms answer different questions (and a real case that makes the agent browse
// costs minutes, measured 2026-12-14: 31 rows in 45 min). Here the (question, draft) pair
// is byte-identical across arms, and only the translator is swapped.
//
// What stays real: the extension module itself (imported, instantiated, handlers driven
// exactly as pi-drives-them), its guards, its masking, its ceilings, its audit rows. Only
// the model is real, nothing else is stubbed — the same trade the form suite makes, with
// the stub replaced by the endpoint. Arms run one after another so latency numbers are
// not competing with each other.
//
// Read the result with scripts/audit-gate.mjs (M1-M8) and scripts/quote-check.mjs, which
// read the arm logs the extension wrote itself — the schema is not re-implemented here.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const AGENT = join(homedir(), ".pi", "agent");
let piAiBase;
try {
	const releases = readdirSync(join(AGENT, "install", "releases")).sort();
	piAiBase = join(AGENT, "install", "releases", releases[releases.length - 1], "node_modules");
} catch {
	// siemens box: pi is a global npm install, no managed install/releases dir (measured 2026-12-11)
	piAiBase = join(homedir(), ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "node_modules");
}
const { streamSimple } = await import("file:///" + join(piAiBase, "@earendil-works", "pi-ai", "dist", "compat.js").replace(/\\/g, "/"));

const [ext, outDir, draftsFile, ...arms] = process.argv.slice(2);
if (!ext || !outDir || !draftsFile || !arms.length) {
	console.log("usage: node scripts/ab-models.mjs <ext.ts> <outDir> <drafts.jsonl> <arm>=<provider/modelId> ...");
	process.exit(2);
}
const limit = Number(process.env.PT_LIMIT ?? 0);
const rows = readFileSync(draftsFile, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l))
	.filter((r) => r.q && r.draft && r.draft.trim());
const cases = limit ? rows.slice(0, limit) : rows;
const modelsCfg = JSON.parse(readFileSync(join(AGENT, "models.json"), "utf8")).providers;
mkdirSync(outDir, { recursive: true });
process.env.PI_TRANSLATOR = "1"; // enabled without a settings block, so the rig is settings-independent

function modelOf(spec) {
	const [provider, ...rest] = spec.split("/");
	const id = rest.join("/");
	const cfg = modelsCfg[provider];
	if (!cfg) throw new Error(`no provider "${provider}" in ${join(AGENT, "models.json")}`);
	const row = (cfg.models ?? []).find((m) => m.id === id);
	if (!row) throw new Error(`no model "${id}" under provider "${provider}" (known: ${(cfg.models ?? []).map((m) => m.id).join(", ")})`);
	return { model: { type: "chat", provider, api: cfg.api, baseUrl: cfg.baseUrl, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] }, ...row }, apiKey: cfg.apiKey };
}

let failures = 0;
for (const arm of arms) {
	const [name, spec] = arm.split("=");
	const { model, apiKey } = modelOf(spec);
	const log = resolve(outDir, `${name}.jsonl`);
	try { rmSync(log); } catch { /* fresh arm */ }
	// A fresh module instance per arm: the extension reads its model and its log path from
	// the environment, and a cached module would answer for the previous arm.
	process.env.PI_TRANSLATOR_MODEL = spec;
	process.env.PI_TRANSLATOR_LOG = log;
	if (!process.env.PT_DEBUG) delete process.env.PI_TRANSLATOR_DEBUG;
	const { default: factory } = await import(`../${ext.replace(/^\.\//, "")}?arm=${name}`);
	const handlers = {};
	factory({ on: (ev, fn) => (handlers[ev] = fn), registerCommand: () => {} });

	const ctx = {
		cwd: isAbsolute(outDir) ? outDir : resolve(outDir),
		hasUI: false,
		isProjectTrusted: () => false,
		signal: undefined,
		model,
		// An endpoint that refuses the request must say so on the console: without this the
		// only trace is the extension's one-line transport warning, and a whole arm can read
		// as "left every draft as written" while it was actually being 400ed.
		modelRegistry: { find: () => model, streamSimple: (m, req, opts) => ({ result: async () => {
			try { return await streamSimple(m, req, { ...opts, apiKey }).result(); }
			catch (e) { console.log(`\n[${name}] endpoint threw: ${String(e?.message ?? e).slice(0, 220)}`); throw e; }
		} }) },
	};

	let delivered = 0, asWritten = 0;
	const t0 = Date.now();
	for (const [i, c] of cases.entries()) {
		const sections = {};
		await handlers.before_agent_start({ prompt: c.q, systemPromptOptions: { sections } }, ctx);
		let out = null;
		try {
			const r = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: c.draft }] } }, ctx);
			out = r?.message?.content?.[0]?.text ?? null;
		} catch (e) {
			console.log(`  [${name}] ${c.name} THREW ${String(e?.message ?? e).slice(0, 90)}`);
			failures++;
		}
		if (out && out !== c.draft) delivered++; else asWritten++;
		process.stdout.write(`\r[${name}] ${i + 1}/${cases.length} delivered=${delivered} asWritten=${asWritten}   `);
	}
	console.log(`\n[${name}] ${spec}: ${cases.length} identical drafts → rewrote ${delivered}, left as written ${asWritten}, wall ${((Date.now() - t0) / 1000).toFixed(0)}s`);
	// The arm's own rows are the evidence; say so out loud when there are none, which is
	// how a wrong model spec or a rejected request would otherwise surface as "0 defects".
	const n = readFileSync(log, "utf8").split("\n").filter((l) => l.trim()).length;
	if (!n) { console.log(`  [${name}] NO AUDIT ROWS — this arm measured nothing`); failures++; }
	writeFileSync(join(outDir, `${name}.arm.json`), JSON.stringify({ arm: name, model: spec, drafts: cases.length, delivered, asWritten, rows: n }, null, 1));
}
console.log(failures ? `\n${failures} arm-level problem(s)` : "\nall arms produced rows");
process.exit(failures ? 1 : 0);
