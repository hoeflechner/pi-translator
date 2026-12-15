/**
 * pi-translator.form.test.ts — async integration test of the delivery path
 * against the REAL extension factory: message_end (user → no call), message_end
 * (assistant → formulate call → translated delivery + draft metadata), the
 * `context` handler restore, and the guard/retry policy. Only the model itself
 * is stubbed. Run: node --experimental-strip-types pi-translator.form.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

process.env.PI_TRANSLATOR = "1"; // enable without settings files (cwd has none)
process.env.PI_TRANSLATOR_CWD_HACK = "1"; // silence linters about ordering
const { default: factory, readRevision } = await import("./pi-translator.ts");

let n = 0;
const t = async (name: string, fn: () => Promise<void>) => {
	try {
		await fn();
	} catch (e) {
		console.error(`FAILED: ${name}\n${(e as Error).message}`);
		process.exit(1);
	}
	n++;
};

const USER_TEXT = "Soll das Depot Dividenden buchen? Bring es als Formular.";

async function main() {
	// Hermetic: loadSettings always reads ~/.pi/agent/settings.json as its base, so an
	// unguarded suite runs against whoever's machine it is on. Measured 2026-12-15: the
	// owner set pi-translator.model for a live test, registry.find() came back null, and
	// every delivery test silently made no call at all; the same inheritance had written 28
	// "stub/m" rows into the developer's PRODUCTION audit log. Pin both knobs here.
	process.env.PI_TRANSLATOR_MODEL = "stub/m";
	process.env.PI_TRANSLATOR_LOG = `/tmp/pt-formtest-${process.pid}.jsonl`;
	const SUITE_LOG = process.env.PI_TRANSLATOR_LOG;
	const handlers: Record<string, (e: any, c: any) => Promise<any>> = {};
	const pi: any = { on: (ev: string, fn: any) => (handlers[ev] = fn), registerCommand: () => {} };
	factory(pi);

	const calls: string[] = [];
	const seenOpts: any[] = [];
	// everything that left the extension: the request as pi would receive it, plus opts
	const wire: { req: any; opts: any }[] = [];
	const counts = { formulate: 0, prompt: 0, reply: 0 };
	// Formulate mode answers "<language>\n<text>" — the header must never reach the user.
	const DE_REPLY = { stopReason: "stop", content: [{ type: "text", text: "German\nKurz gesagt: Das Depot soll Dividenden verbuchen." }] };
	let reply: any = DE_REPLY; // formulate-branch answer, per test
	const EN_PROMPT = { stopReason: "stop", content: [{ type: "text", text: "Should the depot app book dividends in the future?" }] };
	let promptReply: any = null; // translate-direction answer, when a test wants its own
	const ctx: any = {
		cwd: "/tmp/pt-formtest", // no settings file → block-free, quiet
		hasUI: false,
		isProjectTrusted: () => false,
		signal: undefined,
		model: { provider: "stub", id: "m" },
		modelRegistry: {
			find: (p: string, id: string) => (p === "stub" && id === "m" ? { provider: p, id } : null),
			streamSimple: (_m: any, req: any, opts?: any) => ({
				result: async () => {
					const payload = req.messages[0].content as string;
					wire.push({ req, opts });
					if (String(req.systemPrompt).includes("final formulation layer")) { counts.formulate++; seenOpts.push(opts); return reply; }
					calls.push(payload.slice(0, 30));
					if (payload.startsWith("USER REQUEST:")) { counts.prompt++; return promptReply ?? EN_PROMPT; }
					if (payload.includes("\nDRAFT:")) { counts.reply++; return reply; }
					return { stopReason: "error", content: [] };
				},
			}),
		},
	};

	const sections: Record<string, string> = {};
	await t("a human turn runs no translator call at all (F4)", async () => {
		await handlers.before_agent_start({ prompt: USER_TEXT, systemPromptOptions: { sections } }, ctx);
		assert.ok(sections.pi_translator?.includes("English"), "guideline section injected");
		const m = await handlers.message_end({ message: { role: "user", content: USER_TEXT } }, ctx);
		assert.equal(m, undefined, "the user message is not replaced — nothing is translated before the agent starts");
		assert.equal(counts.prompt, 0, "no prompt translation");
		assert.equal(counts.formulate, 0, "no pre-start formulation either");
	});

	await t("the answer is formulated and the header never reaches the reader", async () => {
		const r = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "In short: the depot should book dividends." }] } }, ctx);
		assert.equal(counts.formulate, 1, "every answer is formulated, same-language ones included");
		const delivered = r?.message?.content?.[0]?.text;
		assert.equal(delivered, "Kurz gesagt: Das Depot soll Dividenden verbuchen.", "the language-name line is stripped");
		assert.ok(!/^German\b/m.test(delivered), "no header line in what the user reads");
		assert.equal(r.message.piTranslator.original, "In short: the depot should book dividends.", "the draft stays reachable for the model (F1)");
		// No thinking level is sent in formulate mode at all (owner decision
		// 2026-11-01): a level we pick breaks on models that expose none or name them
		// differently, and the re-derivation we want comes from the endpoint's own
		// default. Asking for "minimal" once cost a rejected request plus a probe
		// retry onto xhigh — 12,788 completion tokens for 6,700 chars.
		assert.equal(seenOpts.at(-1)?.reasoning, undefined, "formulate sends no thinking level — the endpoint default decides");
	});

	await t("a formulation that changed nothing is a logged noop, not a silent pass", async () => {
		const log = `/tmp/pt-noop-${process.pid}.jsonl`;
		try { unlinkSync(log); } catch { /* fresh */ }
		const savedReply = reply;
		process.env.PI_TRANSLATOR_LOG = log;
		try {
			reply = { stopReason: "stop", content: [{ type: "text", text: "English\nThe exact same words as the draft." }] };
			const r = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "The exact same words as the draft." }] } }, ctx);
			assert.equal(r, undefined, "the draft is delivered as written when the polisher did nothing");
			const rows = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
			const noop = rows.find((x) => x.verdict === "noop");
			assert.ok(noop, "and the audit log says so (R6/R7 M2 — this is the weak-model signature)");
			assert.equal(noop.mode, "formulate");
			assert.equal(noop.lang, "English", "the header is parsed even on a noop");
			assert.match(String(noop.rev), /^[0-9a-f]{7}$/, "every row names the build that wrote it — which code a session runs was unanswerable all day");
		} finally {
			reply = savedReply;
			process.env.PI_TRANSLATOR_LOG = SUITE_LOG;
		}
	});

	await t("a question-less machine turn skips visibly, never guessing a language", async () => {
		const log = `/tmp/pt-skip-${process.pid}.jsonl`;
		try { unlinkSync(log); } catch { /* fresh */ }
		const pi2: any = { on: (ev: string, fn: any) => (fresh[ev] = fn), registerCommand: () => {} };
			const fresh: Record<string, (e: any, c: any) => Promise<any>> = {};
		factory(pi2); // new instance: no question, no remembered language
		process.env.PI_TRANSLATOR_LOG = log;
		try {
			await fresh.before_agent_start({ prompt: "", systemPromptOptions: { sections: {} } }, ctx);
			const r = await fresh.message_end({ message: { role: "assistant", content: [{ type: "text", text: "A delegation result arrived with no question to answer." }] } }, ctx);
			assert.equal(r, undefined, "delivered as written rather than guessed into a language");
			const rows = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
			const skip = rows.find((x) => x.verdict === "skip");
			assert.ok(skip, "the skip is visible in the audit log (R4)");
			assert.equal(skip.reason, "no-language-evidence");
		} finally {
			process.env.PI_TRANSLATOR_LOG = SUITE_LOG;
		}
	});

	await t("context handler restores the working-language draft, and leaves the user turn alone", async () => {
		// F1/F3: the transcript keeps the user-language delivery and the model reads
		// the draft it actually wrote. The user message is state, not content —
		// rewriting it would rewrite what the user asked.
		const userMsg = { role: "user", content: USER_TEXT };
		const drafted = { role: "assistant", content: [{ type: "text", text: "Kurz gesagt: Das Depot soll Dividenden verbuchen." }], piTranslator: { original: "In short: the depot should book dividends." } };
		const r = await handlers.context({ messages: [userMsg, drafted] }, ctx);
		assert.ok(r?.messages, "context rewritten");
		assert.equal(r.messages[1].content[0].text, "In short: the depot should book dividends.", "the model sees the working-language draft");
		assert.equal(r.messages[0].content, USER_TEXT, "F3: the user message is handed over as written");
		assert.equal(drafted.content[0].text, "Kurz gesagt: Das Depot soll Dividenden verbuchen.", "session object NOT mutated (transcript keeps the user's language)");
	});

	await t("injected custom-message run (no event.prompt) keeps the delivery language", async () => {
		// Regression 2026-10-14: a delegation_result wakes the session through
		// _startRun({ messageType: "custom" }), so before_agent_start carried no
		// prompt; lastUserPrompt was cleared and every later answer shipped in the
		// working language — silently (measured: 3 of 4 broken answers in one session).
		await handlers.before_agent_start({ prompt: "Soll das Depot Dividenden buchen?", systemPromptOptions: { sections } }, ctx);
		await handlers.message_end({ message: { role: "user", content: "Soll das Depot Dividenden buchen?" } }, ctx);
		await handlers.before_agent_start({ messageType: "custom", systemPromptOptions: { sections } }, ctx);
		const msg = { role: "assistant", content: [{ type: "text", text: "Restating: the depot should book dividends." }] };
		const r = await handlers.message_end({ message: msg }, ctx);
		assert.equal(r?.message?.content?.[0]?.text, "Kurz gesagt: Das Depot soll Dividenden verbuchen.", "answer after an injection is delivered translated");
		assert.equal(r?.message?.piTranslator?.original, "Restating: the depot should book dividends.", "English draft kept as metadata");
	});

	await t("guard rejection is not retried; a transport error is retried once", async () => {
		// Retrying a deterministic guard rejection with a byte-identical request can
		// only reproduce it — it just doubles cost and latency on every turn.
		const draft = "Restating: the depot should book dividends and record them as cash ledger entries.";
		const msg = { role: "assistant", content: [{ type: "text", text: draft }] };
		reply = { stopReason: "stop", content: [{ type: "text", text: "German\n" + draft }] }; // verbatim echo → noop, not a retry
		const before = counts.formulate;
		const r = await handlers.message_end({ message: msg }, ctx);
		assert.equal(counts.formulate - before, 1, "one call, no identical retry");
		assert.equal(r, undefined, "original answer delivered");
		reply = { stopReason: "error", content: [] }; // the fluke class IS retried
		const before2 = counts.formulate;
		await handlers.message_end({ message: msg }, ctx);
		// 2, not 3: with no thinking level sent there is no probe to pay — an empty
		// answer is a transport failure, retried exactly once.
		assert.equal(counts.formulate - before2, 2, "transport error gets its one retry, no probe");
		reply = DE_REPLY;
	});

	await t("a lost placeholder gets one repair attempt that says what was lost", async () => {
		// The draft contains one protected span (inline code) → masked to ⟦0⟧.
		// The polisher's first answer drops it. Retrying byte-identical would
		// reproduce the loss; retrying with the diagnosis is a different request.
		const draft = "Start the daemon first: `pi-web-sessiond` owns the socket.";
		const log = `/tmp/pt-repair-${process.pid}.jsonl`;
		try {
			unlinkSync(log);
		} catch {
			/* fresh */
		}
		const saved = reply;
		const seen: string[] = [];
		process.env.PI_TRANSLATOR_LOG = log;
		try {
			reply = {
				stopReason: "stop",
				content: [{ type: "text", text: "German\nDer Daemon besitzt den Socket — zuerst starten." }], // ⟦0⟧ gone
			};
			const orig = ctx.modelRegistry.streamSimple;
			ctx.modelRegistry.streamSimple = (m: any, req: any, opts?: any) => {
				const payload = String(req.messages[0].content);
				seen.push(payload);
				const fixed = payload.includes("ATTENTION:")
					? { stopReason: "stop", content: [{ type: "text", text: "German\nDer Daemon besitzt den Socket — zuerst `⟦0⟧` starten." }] }
					: reply;
				return { result: async () => fixed };
			};
			const r = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: draft }] } }, ctx);
			ctx.modelRegistry.streamSimple = orig;
			assert.equal(seen.length, 2, "one repair attempt, no loop");
			assert.match(seen[1], /ATTENTION:/, "the retry says what went wrong");
			assert.match(seen[1], /Missing from your answer: ⟦0⟧/, "and names the lost placeholder");
			assert.doesNotMatch(seen[0], /ATTENTION:/, "the first request was clean");
			const delivered = r?.message?.content?.[0]?.text ?? "";
			assert.match(delivered, /`pi-web-sessiond`/, "the protected span is back — the repair shipped, not the raw draft");
			const rows = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
			assert.ok(rows.some((x) => x.placeholder_repair === true), "the audit row says a repair was attempted");
			// And when even the repair fails, the operator must be able to see WHY
			// from the log — "rejected by the placeholders guard" alone is no clue.
			reply = { stopReason: "stop", content: [{ type: "text", text: "German\nDer Daemon besitzt den Socket — zuerst starten." }] };
			const stubborn = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: draft }] } }, ctx);
			assert.equal(stubborn, undefined, "the raw draft ships after the repair failed too");
			const dead = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.verdict === "reject").pop();
			assert.deepEqual(dead.placeholders_missing, [0], "the row names the marker that was lost");
			assert.deepEqual(dead.placeholders_dups, []);
			assert.equal(dead.placeholder_repair, true, "and that a repair was attempted before giving up");
			reply = saved;
		} finally {
			reply = saved;
			process.env.PI_TRANSLATOR_LOG = SUITE_LOG;
		}
	});

	await t("a timed-out call is not retried (the double-stall class)", async () => {
		// The ceiling aborts the request; the endpoint then answers stopReason
		// "error" (or "stop" with empty content). Labelled "transport" that was a
		// fluke, so the retry paid the ceiling a SECOND time: the user watched 50 s
		// of nothing for a call that had already failed at 25 (field report 20:19).
		const draft = "A long enough draft that the ceiling is what ends this call at all.";
		const saved = reply;
		const savedEnv = process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS;
		process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS = "40";
		const hang = ctx.modelRegistry.streamSimple;
		ctx.modelRegistry.streamSimple = () => ({
			result: async () => {
				counts.formulate++;
				await new Promise((r) => setTimeout(r, 400));
				return { stopReason: "error", content: [] };
			},
		});
		try {
			const before = counts.formulate;
			const r = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: draft }] } }, ctx);
			assert.equal(r, undefined, "the draft is delivered rather than withheld");
			assert.equal(counts.formulate - before, 1, "one call — a slow model retried is a double stall");
		} finally {
			ctx.modelRegistry.streamSimple = hang;
			reply = saved;
			if (savedEnv === undefined) delete process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS;
			else process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS = savedEnv;
		}
	});

	await t("compaction summary reaches the model in the working language", async () => {
		// pi builds the summary from the STORED (user-language) deliveries and never
		// runs the summarizer through transformContext — without this the model
		// context grows target-language text exactly in the long-session regime.
		const summary = { role: "compactionSummary", summary: "Der Nutzer wollte eine Depot-App, die Dividenden verbucht.", tokensBefore: 1234, timestamp: 1 };
		const r = await handlers.context({ messages: [summary] }, ctx);
		assert.ok(r?.messages, "summary rewritten for the model");
		assert.equal(r.messages[0].summary, EN_PROMPT.content[0].text, "model sees the working-language summary");
		assert.equal(summary.summary, "Der Nutzer wollte eine Depot-App, die Dividenden verbucht.", "session object NOT mutated (transcript keeps the user's language)");
		const before = counts.prompt;
		await handlers.context({ messages: [{ ...summary }] }, ctx); // pi hands a fresh clone every request
		assert.equal(counts.prompt, before, "cached by text digest — not re-translated per request");
	});

	await t("a summary that comes back shrunken is refused, not delivered", async () => {
		// 2026-12-15: raising the ceiling let the summary call finish — and at the old
		// 2048-token cap it finished with 5 954 of 20 342 characters. That text would have
		// replaced the model's own context: a compaction summary that quietly lost 70 % of
		// the session. Rewriting into the working language loses no half of a document, so
		// a shrink this large is a cut-off and the source stays.
		const long = "Der Nutzer wollte eine Depot-App, die Dividenden verbucht, mit CSV-Import, Monatsreport und Bankanbindung, und dazu Tests für alle Buchungsarten.";
		const saved = promptReply;
		promptReply = { stopReason: "stop", content: [{ type: "text", text: "The user wanted a depot app." }] };
		const r = await handlers.context({ messages: [{ role: "compactionSummary", summary: long, tokensBefore: 1, timestamp: 1 }] }, ctx);
		promptReply = saved;
		assert.ok(!r || r.messages?.[0]?.summary === long, "a third of a document is not a translation — the model keeps the summary it had");
	});

	await t("every call leaves with a system prompt and an output cap on the wire", async () => {
		// Measured 2026-12-11: a harness that imported pi-ai's INNER module
		// (dist/api/openai-completions.js) dropped context.systemPrompt silently — no
		// error, just an answer with no instructions — and the session that read it
		// blamed the gateway. The one thing that keeps that class of bug visible here
		// is asserting what the extension actually hands pi, not just what it renders.
		const f = wire.filter((w) => String(w.req.systemPrompt).includes("final formulation layer")).at(-1);
		assert.ok(f?.req.systemPrompt?.length > 200, "formulate goes out with its system prompt, not an empty one");
		assert.equal(f.req.messages.length, 1, "one user message: the QUESTION+DRAFT payload");
		assert.equal(f.req.messages[0].role, "user");
		assert.equal(f.opts.maxTokens, 8192, "formulate capped at FORMULATE_MAX_TOKENS — pi would otherwise pass the model row's 32k");
		const s = wire.filter((w) => !String(w.req.systemPrompt).includes("final formulation layer")).at(-1);
		assert.ok(s?.req.systemPrompt?.length > 100, "the translate-direction call carries its system prompt too");
		assert.equal(s.opts.maxTokens, 8192, "translate capped at TRANSLATE_MAX_TOKENS — its payload is a compaction summary, and 2048 truncated a real 20 342-char one to 5 954");
		assert.equal(s.opts.reasoning, "low", "translate asks for a level the endpoint actually takes (formulate deliberately asks for none)");
		// The ceilings have to reach pi-ai and not just sit in our own timer: a
		// non-streaming endpoint that accepts the request and answers slowly is stopped by
		// the fetch timeout, and ctx.signal is undefined whenever pi is not streaming.
		assert.equal(s.opts.timeoutMs, 180000, "translate sends the 3 min ceiling as timeoutMs (the real summary took 119 s complete at reasoning low)");
		assert.equal(f.opts.timeoutMs, 300000, "formulate sends its 5 min ceiling as timeoutMs");
	});

	await t("stopReason aborted is a failure, never a truncated translation", async () => {
		// pi-ai reports an aborted stream as "aborted". It used to fall through as
		// stop="stop" and hand the user half an answer dressed up as a finished one.
		const log = `/tmp/pt-abort-${process.pid}.jsonl`;
		try { unlinkSync(log); } catch { /* fresh */ }
		const saved = reply;
		process.env.PI_TRANSLATOR_LOG = log;
		const errs: string[] = [];
		const realErr = console.error;
		try {
			reply = { stopReason: "aborted", content: [{ type: "text", text: "Deutsch\nDer Mutex schützt" }] };
			console.error = (...a: any[]) => errs.push(a.join(" "));
			const r = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "The mutex guards shared state and blocks the caller until it is free." }] } }, ctx);
			console.error = realErr;
			assert.equal(r, undefined, "an aborted stream is never delivered as a translation");
			assert.ok(!errs.some((e) => /WARNING/i.test(e)), "a cancelled translation gets no warning — the run is being torn down: " + errs.join(" | "));
			const rows = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
			const row = rows.at(-1);
			assert.equal(row.verdict, "error", "and the audit log says aborted, not text");
			assert.equal(row.reason, "aborted");
		} finally {
			console.error = realErr;
			reply = saved;
			process.env.PI_TRANSLATOR_LOG = SUITE_LOG;
		}
	});

	await t("an endpoint refusal says why in the log, instead of just transport", async () => {
		// Twice on 2026-12-14 a row read `reason:"transport"` and nothing else, and both
		// times the truth was one field away: one was a 400 ("Unexpected reasoning effort
		// minimal"), the other an empty completion. Guessing cost a re-run each time.
		const log = `/tmp/pt-err-${process.pid}.jsonl`;
		try { unlinkSync(log); } catch { /* fresh */ }
		const saved = reply;
		process.env.PI_TRANSLATOR_LOG = log;
		const realErr = console.error;
		try {
			reply = { stopReason: "error", errorMessage: "400: Unexpected reasoning effort minimal", content: [] };
			console.error = () => {};
			await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "The mutex guards shared state and blocks the caller until it is free." }] } }, ctx);
			console.error = realErr;
			const rows = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
			const row = rows.at(-1);
			assert.equal(row.verdict, "error");
			assert.equal(row.reason, "transport");
			assert.match(String(row.err), /Unexpected reasoning effort/, "the endpoint's own words reach the log");
			assert.equal(row.stop, null, "no finish reason is claimed for a call that never produced one");
			reply = { stopReason: "stop", content: [] };
			await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "The mutex guards shared state and blocks the caller until it is free." }] } }, ctx);
			const empty = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
			assert.equal(empty.err, "empty completion", "thinking that produced no text is named as such");
		} finally {
			console.error = realErr;
			reply = saved;
			process.env.PI_TRANSLATOR_LOG = SUITE_LOG;
		}
	});

	await t("a language claim that is neither the target nor the working language is rejected", async () => {
		// 2026-12-11 A/B: a candidate model answered four of ten German deliveries with
		// lightly edited English, every one of them claiming lang "English" and shipping
		// as verdict "text". The claim was logged and compared to nothing.
		const log = `/tmp/pt-lang-${process.pid}.jsonl`;
		try { unlinkSync(log); } catch { /* fresh */ }
		const saved = reply;
		process.env.PI_TRANSLATOR_LOG = log;
		const rows = () => readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
		try {
			// A German turn first, so the sticky lastLang gives the next turn a target.
			await handlers.message_end({ message: { role: "user", content: "Nenne die Eigenschaften eines Mutex." } }, ctx);
			reply = { stopReason: "stop", content: [{ type: "text", text: "Deutsch\nEin Mutex schützt gemeinsamen Zustand und blockiert den Aufrufer bis zur Freigabe." }] };
			const ok = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "A mutex guards shared state and blocks the caller until it is released." }] } }, ctx);
			assert.ok(String(ok?.message?.content?.[0]?.text ?? "").includes("Mutex"), "an unknown language name stays deliverable — refusing a good answer over a naming accident is worse");

			// Machine-style turn: prose under the evidence threshold, so the target is the
			// remembered German and the English claim is now checkable.
			await handlers.message_end({ message: { role: "user", content: "ok" } }, ctx);
			reply = { stopReason: "stop", content: [{ type: "text", text: "English\nA mutex guards shared state and blocks the caller until it is released." }] };
			const before = counts.formulate;
			const bad = await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "A mutex guards shared state and blocks the caller until it is released." }] } }, ctx);
			assert.equal(bad, undefined, "English for a remembered German target is not a translation");
			assert.equal(counts.formulate - before, 1, "a deterministic rejection does not retry");
			const row = rows().at(-1);
			assert.equal(row.verdict, "reject");
			assert.equal(row.reason, "wrong-language", "and the row says which guard bit");
		} finally {
			reply = saved;
			process.env.PI_TRANSLATOR_LOG = SUITE_LOG;
		}
	}, 30_000);

	await t("readRevision resolves a revision in a plain checkout AND in a git worktree", async () => {
		// Measured 2026-12-11: in a worktree .git is a file, not a directory, so the
		// old single readFileSync threw ENOTDIR and every audit row carried rev=null —
		// which failed the rev assertion above for every worktree run.
		const root = mkdtempSync("/tmp/pt-rev-");
		try {
			const SHA = "0123456789abcdef0123456789abcdef01234567";
			const common = join(root, "repo.git");
			const wtGit = join(common, "worktrees", "feat");
			mkdirSync(join(common, "refs", "heads", "feat"), { recursive: true });
			mkdirSync(wtGit, { recursive: true });
			writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
			writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/feat/x\n"); // worktree HEAD, branch with a slash
			writeFileSync(join(wtGit, "commondir"), "../..\n");
			writeFileSync(join(common, "refs", "heads", "feat", "x"), SHA + "\n");
			const wt = join(root, "wt");
			mkdirSync(wt);
			writeFileSync(join(wt, ".git"), `gitdir: ${wtGit}\n`);
			assert.equal(readRevision(wt), SHA.slice(0, 7), "worktree: pointer → HEAD → commondir → ref in the common dir");

			// same worktree with the loose ref gone: packed-refs in the common dir must answer
			unlinkSync(join(common, "refs", "heads", "feat", "x"));
			writeFileSync(join(common, "packed-refs"), `# pack-refs with: peeled\n${SHA} refs/heads/feat/x\n${SHA} refs/heads/main\n`);
			assert.equal(readRevision(wt), SHA.slice(0, 7), "worktree packed-refs fallback");

			// plain checkout: .git is a directory with its own HEAD and refs
			const plain = join(root, "plain");
			mkdirSync(join(plain, ".git", "refs", "heads"), { recursive: true });
			writeFileSync(join(plain, ".git", "HEAD"), "ref: refs/heads/main\n");
			writeFileSync(join(plain, ".git", "refs", "heads", "main"), SHA + "\n");
			assert.equal(readRevision(plain), SHA.slice(0, 7), "plain checkout still resolves");

			// detached HEAD in the worktree: sha written straight into HEAD
			writeFileSync(join(wtGit, "HEAD"), SHA + "\n");
			assert.equal(readRevision(wt), SHA.slice(0, 7), "detached HEAD");

			assert.equal(readRevision(root), null, "a dir without any .git leaves rev null, it does not throw");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	await t("a run whose signal is already aborted never reaches the wire — a cancelled draft is not translated", async () => {
		// Measured 2026-12-11 (real pi rpc, rpc abort): the aborted turn still ran
		// message_end with ctx.signal ABORTED, the relay registered on a fired signal
		// could never fire, and 5/5 cancelled turns got a full formulation delivered.
		const log = `/tmp/pt-abort-pre-${process.pid}.jsonl`;
		try { unlinkSync(log); } catch { /* fresh */ }
		const saved = reply;
		const savedSignal = ctx.signal;
		process.env.PI_TRANSLATOR_LOG = log;
		try {
			reply = { stopReason: "stop", content: [{ type: "text", text: "Deutsch\nEin Spinlock wartet durch aktives Pollen der Sperre." }] };
			const before = counts.formulate;
			ctx.signal = AbortSignal.abort(); // already fired — addEventListener("abort") is a no-op
			const r = await handlers.message_end({ message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "A spinlock waits by actively polling the loc" }] } }, ctx);
			assert.equal(r, undefined, "nothing of a cancelled run is delivered");
			assert.equal(counts.formulate, before, "the model is not even asked — an aborted signal must not reach the endpoint");
			const rows = readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
			const row = rows.at(-1);
			assert.equal(row.verdict, "error", "the audit row records the cancelled call");
			assert.equal(row.reason, "aborted");
		} finally {
			ctx.signal = savedSignal;
			reply = saved;
			process.env.PI_TRANSLATOR_LOG = SUITE_LOG;
		}
	});

	await t("a settings target equal to the working language still forces, guards and logs", async () => {
		// Review 2026-12-14 MAJOR-4: 5d4d2ce/98f96ca removed the `forced === working → null`
		// neutralisation from BOTH entry points and shipped no test pinning either — and that
		// nulling was the defect (measured 2026-12-11: "target": "English" delivered 5/5
		// German answers; /translator English — the same forced, set by command — worked).
		const root = mkdtempSync("/tmp/pt-forced-");
		const log = `/tmp/pt-forced-${process.pid}.jsonl`;
		try { unlinkSync(log); } catch { /* fresh */ }
		const saved = reply;
		process.env.PI_TRANSLATOR_LOG = log;
		try {
			mkdirSync(join(root, ".pi"), { recursive: true });
			writeFileSync(join(root, ".pi", "settings.json"), JSON.stringify({ "pi-translator": { target: "English" } }));
			const fresh: Record<string, (e: any, c: any) => Promise<any>> = {};
			factory({ on: (ev: string, fn: any) => (fresh[ev] = fn), registerCommand: () => {} });
			// find() must answer here: a user-level settings.json that pins pi-translator.model
			// is merged into every load, and a null translator would skip delivery for the
			// wrong reason on a different machine.
			const ctx2 = { ...ctx, cwd: root, isProjectTrusted: () => true, modelRegistry: { find: () => ({ provider: "stub", id: "m" }), streamSimple: ctx.modelRegistry.streamSimple } };
			await fresh.before_agent_start({ prompt: "Warum schlägt der Watchdog im Teststand periodisch aus?", systemPromptOptions: { sections: {} } }, ctx2);
			reply = { stopReason: "stop", content: [{ type: "text", text: "English\nThe watchdog fires because the task blocks longer than its timeout allows." }] };
			const before = counts.formulate;
			const r = await fresh.message_end({ message: { role: "assistant", content: [{ type: "text", text: "The watchdog fires because the task blocks past the timeout." }] } }, ctx2);
			assert.equal(counts.formulate, before + 1, "the formulation call still happens — the shortcut saved nothing");
			assert.equal(r?.message?.content?.[0]?.text, "The watchdog fires because the task blocks longer than its timeout allows.", "target == working is a polish-pin, not a no-op");
			const row = () => readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
			assert.equal(row().target, "English", "the row says what the reader was owed (audit-gate M8)");
			assert.equal(row().stop, "stop", "and how the call finished — without it a truncated answer and a slow one look identical in the log");
			assert.match(String(row().q), /Watchdog/, "and records the question, so the gate can tell what was owed on turns where no target was ever resolved");
			// the guard the nulling used to discard: an answer BADGED German is refused when
			// the reader was owed English
			reply = { stopReason: "stop", content: [{ type: "text", text: "German\nEin Spinlock wartet durch aktives Pollen der Sperre." }] };
			const bad = await fresh.message_end({ message: { role: "assistant", content: [{ type: "text", text: "A spinlock waits by actively polling the lock." }] } }, ctx2);
			assert.equal(bad, undefined, "a German-badge answer for a forced-English reader is not delivered");
			assert.equal(row().verdict, "reject");
			assert.equal(row().reason, "wrong-language", "forced mode means the language guards are on");
		} finally {
			reply = saved;
			process.env.PI_TRANSLATOR_LOG = SUITE_LOG;
			rmSync(root, { recursive: true, force: true });
		}
	});

	console.log(`pi-translator.form.test.ts: ${n} tests passed`);
}
main();
