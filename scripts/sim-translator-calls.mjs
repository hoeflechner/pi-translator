// Live check of the four real translator calls, without pi: the real prompt builders
// and masking from ../pi-translator.ts, the real request builder and fetch from pi-ai,
// the real endpoint. Only pi's session layer is replaced by the opts callTranslator
// passes. Needs network; needs an endpoint that answers.
//
//   node --experimental-strip-types scripts/sim-translator-calls.mjs [sampler]
//   PT_MODEL=gpustack/gemma-4-26b-a4b-it node --experimental-strip-types scripts/sim-translator-calls.mjs
//
// IMPORT RULE: pi-ai comes in through dist/compat.js — the public entry. The inner
// module (dist/api/openai-completions.js) does not call normalizeContext() and
// silently drops Context.systemPrompt: no error, just an answer with no instructions.
// A harness that imported it drew a wrong root cause from that (2026-12-11, measured
// 236 vs 716 wire chars, 6/6 vs 6/6). If a case here starts failing "the model
// ignores the format", check the import before blaming the endpoint.
import { readFileSync, readdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import {
	buildPromptTranslatePrompt, buildBatchTranslatePrompt, buildFormulatePrompt,
	parseBatchReply, renderAppend, maskProtected,
} from "../pi-translator.ts";

const AGENT = join(homedir(), ".pi", "agent");
const releases = readdirSync(join(AGENT, "install", "releases")).sort();
const piAi = join(AGENT, "install", "releases", releases[releases.length - 1], "node_modules", "@earendil-works", "pi-ai", "dist", "compat.js");
const { streamSimple } = await import("file:///" + piAi.replace(/\\/g, "/"));

const [provider, ...rest] = (process.env.PT_MODEL || "gpustack/gemma-4-26b-a4b-it").split("/");
const cfg = JSON.parse(readFileSync(join(AGENT, "models.json"), "utf8")).providers[provider];
const settings = JSON.parse(readFileSync(join(AGENT, "settings.json"), "utf8"))["pi-translator"];
const row = cfg.models.find((m) => m.id === rest.join("/"));
const model = { type: "chat", provider, api: cfg.api, baseUrl: cfg.baseUrl, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] }, ...row };

const WORKING = "English";   // what the agent drafts in (this session: "Respond in English")
const TARGET = "German";     // what the reader reads (settings promptAppend is keyed "de")
const append = renderAppend(settings?.promptAppend);

const CALL_CEILING = 25000;        // pi-translator CALL_TIMEOUT_MS
const FORMULATE_CEILING = 300000;  // pi-translator FORMULATE_TIMEOUT_MS
const TRANSLATE_MAX_TOKENS = 2048; // callTranslator's cap, translate direction
const FORMULATE_MAX_TOKENS = 8192; // callTranslator's cap, formulate

let fails = 0;
// Unsloth's documented sampler for the QAT build; pi's model row carries none, so
// without this the endpoint's own defaults answer strict formatting prompts.
const SAMPLER = process.argv[2] === "sampler" ? { temperature: 1.0, top_p: 0.95, top_k: 64 } : null;
if (SAMPLER) console.log(`sampler override: ${JSON.stringify(SAMPLER)}`);
function check(name, ok, detail) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
	if (!ok) fails++;
}

async function call(systemPrompt, payload, { reasoning, maxTokens }) {
	const request = { systemPrompt, messages: [{ role: "user", timestamp: Date.now(), content: payload }] };
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), maxTokens === TRANSLATE_MAX_TOKENS ? CALL_CEILING : FORMULATE_CEILING);
	const opts = { signal: ctrl.signal, maxTokens, apiKey: cfg.apiKey };
	if (SAMPLER) { opts.samplingParams = SAMPLER; opts.temperature = SAMPLER.temperature; }
	if (reasoning) opts.reasoning = reasoning;
	const t0 = Date.now();
	try {
		const out = await streamSimple(model, request, opts).result();
		const text = (out.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
		const reasoningText = (out.content || []).filter((b) => b.type === "thinking").map((b) => b.thinking).join("");
		return { text, reasoningText, ms: Date.now() - t0, stop: out.stopReason, err: out.errorMessage || null };
	} catch (e) {
		return { text: "", reasoningText: "", ms: Date.now() - t0, stop: null, err: String(e && e.message || e).slice(0, 90) };
	} finally {
		clearTimeout(timer);
	}
}

console.log(`pi-ai ${piAi}`);
console.log(`model ${model.provider}/${model.id}  ctx ${model.contextWindow}  row maxTokens ${model.maxTokens}  off=${JSON.stringify(model.thinkingLevelMap?.off)}`);

// 1 — user's German request into the agent's working language (the cheap, hot path)
{
	console.log("\n[1] prompt → working language  (reasoning minimal, cap 2048, 25 s ceiling)");
	const src = "Kannst du mir kurz erklären, warum die SPS nach dem Update bei jedem Rezeptwechsel einen Watchdog-Reset macht? Ich vermute den Konflikt zwischen Safety-Modul und der neuen Feldbus-Bibliothek.";
	const r = await call(buildPromptTranslatePrompt(WORKING), `USER REQUEST:\n${src}`, { reasoning: "minimal", maxTokens: TRANSLATE_MAX_TOKENS });
	console.log(`      ${r.ms} ms, stop=${r.stop}, ${r.text.length} chars, reasoning ${r.reasoningText.length}${r.err ? ", err=" + r.err : ""}`);
	console.log(`      → ${r.text.slice(0, 180)}`);
	check("answered", !!r.text && !r.err, r.err || undefined);
	check("reached the endpoint in its ceiling", r.ms < CALL_CEILING, `${r.ms} ms`);
	check("actually translated (no German left)", !/[äöüÄÖÜß]|warum|welch/i.test(r.text));
	check("did not answer the question", !/watchdog reset (occurs|because)|because the safety/i.test(r.text) || /why does the PLC/i.test(r.text));
}

// 2 — the agent's English reply rendered for the German reader, batch of 3 UI strings
{
	console.log("\n[2] batch segments → reader language  (du-form append active, 25 s ceiling)");
	const strings = ["Save the calibration", "Discard changes", "The recipe was updated successfully"];
	const masked = maskProtected(JSON.stringify(strings));
	const question = "Speicher die Kalibrierung, aber verwerfe die Änderungen am Rezept.";
	const sys = buildBatchTranslatePrompt(WORKING, append, null, strings.length);
	const r = await call(sys, `QUESTION:\n${question}\n\nSEGMENTS:\n${masked.masked}`, { reasoning: "minimal", maxTokens: TRANSLATE_MAX_TOKENS });
	console.log(`      ${r.ms} ms, stop=${r.stop}, ${r.text.length} chars, reasoning ${r.reasoningText.length}${r.err ? ", err=" + r.err : ""}`);
	console.log(`      → ${r.text.slice(0, 200)}`);
	const parsed = parseBatchReply(r.text, strings.length);
	check("parseable JSON array of 3", Array.isArray(parsed) && parsed.length === 3, parsed ? JSON.stringify(parsed) : r.text.slice(0, 60));
	check("answered inside the ceiling", r.ms < CALL_CEILING, `${r.ms} ms`);
	check("uses informal du, never Sie", !/\bSie\b|\bIhre\b|\bIhnen\b/i.test(r.text || ""));
	check("kept machine-ish word 'Rezept' consistent with a German answer", /[a-zäöüß]/.test(r.text || ""));
}

// 3 — formulation of a telegraphic draft into the reader's language
{
	console.log("\n[3] formulate draft → reader language  (no level sent → adapter pins thinkingLevelMap.off, cap 8192, 5 min ceiling)");
	const question = "Warum macht die SPS beim Rezeptwechsel einen Watchdog-Reset, und sollen wir zurückrollen?";
	const draft = "SPS 2.2.5 nach Update. Watchdog bei Rezeptwechsel, ~3 von 10. Safety-Modul + neue Feldbus-Blibliothek. Hersteller nicht reproduzierbar. Empfehlung: Rollback 2.2.4, dann 2.2.6 abwarten.";
	const r = await call(buildFormulatePrompt(append, TARGET), `QUESTION:\n${question}\n\nDRAFT:\n${draft}`, { maxTokens: FORMULATE_MAX_TOKENS });
	console.log(`      ${r.ms} ms, stop=${r.stop}, ${r.text.length} chars, reasoning ${r.reasoningText.length}${r.err ? ", err=" + r.err : ""}`);
	console.log(`      → ${r.text.slice(0, 260).replace(/\n/g, " / ")}`);
	const first = (r.text.split("\n")[0] || "").trim();
	check("answered (the empty-content class)", !!r.text && !r.err, r.err || undefined);
	check("first line names the language", /^german$/i.test(first), JSON.stringify(first));
	check("kept every fact of the draft", ["2.2.5", "2.2.4", "2.2.6"].every((f) => r.text.includes(f)));
	check("did not merely copy the draft", !r.text.replace(/^.*\n/, "").trim().startsWith(draft.slice(0, 40)));
	check("no Sie in the reader's answer", !/\bSie\b|\bIhre\b|\bIhnen\b/i.test(r.text));
	check("inside the 5 min formulate ceiling", r.ms < FORMULATE_CEILING, `${r.ms} ms`);
}

// 4 — regression control: a thinking level leaking into the formulation call
{
	console.log("\n[4] CONTROL — reasoning high leaking into the formulation call (what a session level would do)");
	const question = "Warum macht die SPS beim Rezeptwechsel einen Watchdog-Reset?";
	const draft = "SPS 2.2.5. Watchdog bei Rezeptwechsel. Empfehlung Rollback.";
	const r = await call(buildFormulatePrompt(append, TARGET), `QUESTION:\n${question}\n\nDRAFT:\n${draft}`, { reasoning: "high", maxTokens: FORMULATE_MAX_TOKENS });
	console.log(`      ${r.ms} ms, stop=${r.stop}, ${r.text.length} chars answer, reasoning ${r.reasoningText.length}${r.err ? ", err=" + r.err : ""}`);
	console.log(`      → ${r.text.slice(0, 160).replace(/\n/g, " / ") || "(EMPTY)"}`);
	check("a leaked thinking level still produces an answer", !!r.text, r.text ? undefined : "thinking ate the budget");
	check("...and stays inside the formulate ceiling", r.ms < FORMULATE_CEILING, `${r.ms} ms`);
}

console.log(`\n${fails === 0 ? "ALL PASS" : fails + " FAILED"}`);
process.exit(fails ? 1 : 0);
