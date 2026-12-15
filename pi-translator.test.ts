/**
 * pi-translator.test.ts — spec §6.1 + §6.7. Pure helpers only, no LLM, no pi
 * runtime. Run: node --experimental-strip-types pi-translator.test.ts
 */
import assert from "node:assert/strict";
import { proseOnly, scriptsOf, scriptGuardOk, lengthOk, renderAppend, buildPromptTranslatePrompt, workingGuideline, withReminder, maskProtected, unmaskProtected, differsFromSource, replaceText, buildFormulatePrompt, parseLanguageName, canonicalLangName, splitLanguageHeader, normText, ratioOf, callCeilingMs, sharedWordShare, wrongLanguage, forcedSkipsScriptGuard, translateReasoning } from "./pi-translator.ts";

let n = 0;
const t = (name: string, fn: () => void) => {
	try {
		fn();
	} catch (e) {
		console.error(`FAILED: ${name}\n${(e as Error).message}`);
		process.exit(1);
	}
	n++;
};

/* proseOnly: code stripped, prose kept (§4 scope) */
t("prose strips fenced + inline code", () => {
	const p = proseOnly("intro\n```bash\nls\n```\n中文 outro `命令`");
	assert.equal(p.includes("ls"), false, "fenced content removed");
	assert.equal(p.includes("命令"), false, "inline code removed");
	assert.ok(p.includes("intro") && p.includes("中文 outro"), "surrounding prose kept");
});

/* scriptsOf (§4.2 evidence sets) */
t("scriptsOf detects distinct scripts", () => {
	assert.ok(scriptsOf("Hallo").has("Latin"));
	assert.ok(scriptsOf("contra端口").has("Han"));
	assert.ok(scriptsOf("привет").has("Cyrillic"));
	assert.ok(scriptsOf("こんにちは").has("Hiragana"));
});

/* §6.7 script-guard: Latin question + English draft REJECTS CJK leak */
t("script-guard rejects CJK leak into German answer", () => {
	const q = "Was ist ein Port-Konflikt?";
	const draft = "A port conflict is when two apps want the same port.";
	const leaked = "Ein Port-Konflikt contra端口 wenn zwei Apps denselben Port wollen.";
	assert.equal(scriptGuardOk(leaked, q, draft), false);
});

t("script-guard passes clean German answer", () => {
	const q = "Was ist ein Port-Konflikt?";
	const draft = "A port conflict is when two apps want the same port.";
	const clean = "Ein Port-Konflikt liegt vor, wenn zwei Apps denselben Port belegen wollen.";
	assert.equal(scriptGuardOk(clean, q, draft), true);
});

t("script-guard passes code-block CJK (§4.1: outside fences only)", () => {
	const q = "Was ist ein Port-Konflikt?";
	const draft = "Run `netstat` to check.\n```sh\n# 端口 means port\nnetstat\n```";
	const clean = "Führe `netstat` aus.\n```sh\n# 端口 means port\nnetstat\n```";
	assert.equal(scriptGuardOk(clean, q, draft), true);
});

t("script-guard licenses CJK for a CJK question (table-free §4.2)", () => {
	const q = "ポートの競合とは何ですか？";
	const draft = "A port conflict is when two apps want the same port.";
	const translated = "ポートの競合とは、二つのアプリが同じポートを要求することです。";
	assert.equal(scriptGuardOk(translated, q, draft), true);
});

t("script-guard rejects Cyrillic leak into Latin-target answer", () => {
	const q = "Was ist ein Port-Konflikt?";
	const draft = "A port conflict is when two apps want the same port.";
	const leak = "Ein Port-Konflikt liegt перед, wenn zwei Apps denselben Port wollen.";
	assert.ok(scriptsOf(leak).has("Cyrillic"), "leak must contain a Cyrillic word");
	// Cyrillic is absent from QUESTION∪DRAFT (both Latin) → must fail the guard.
	assert.equal(scriptGuardOk(leak, q, draft), false);
});

/* length sanity (§4.4) */
t("lengthOk passes proportional, fails truncation/expansion", () => {
	const draft = "x".repeat(100);
	assert.equal(lengthOk("y".repeat(100), draft), true);
	assert.equal(lengthOk("y".repeat(60), draft), true); // 0.6×
	assert.equal(lengthOk("y".repeat(30), draft), false); // 0.3× truncated
	assert.equal(lengthOk("y".repeat(300), draft), false); // 3× expanded
});

/* renderAppend (§3 {append}) */
t("renderAppend: general always, per-language labeled, empties skipped", () => {
	const s = renderAppend({ "*": "Be concise.", de: "Use du.", fr: "  ", es: "  x  " });
	assert.ok(s.includes("Be concise."));
	assert.ok(s.includes("[de] Use du."));
	assert.ok(s.includes("[es] x"));
	assert.ok(!s.includes("[fr]"), "blank value skipped");
	// general before labeled
	assert.ok(s.indexOf("Be concise.") < s.indexOf("[de]"));
});

t("renderAppend empty → empty string (no dangling header)", () => {
	assert.equal(renderAppend(undefined), "");
	assert.equal(renderAppend({}), "");
	assert.equal(renderAppend({ de: "  " }), "");
});

/* F4 (docs/06): one always-on formulation call replaces detect + translate + gate */
t("formulate prompt: infer target from the QUESTION, or take an explicit one", () => {
	const auto = buildFormulatePrompt("", null);
	assert.ok(/language the QUESTION is written in/i.test(auto), "auto mode infers the target");
	const fixed = buildFormulatePrompt("", "Deutsch");
	assert.ok(/Write the final answer in Deutsch\./.test(fixed), "an explicit target (forced or remembered) is stated, not inferred");
	assert.ok(!/language the QUESTION is written in/i.test(fixed), "and the inference line is gone, not both");
});

t("the translate direction asks for a level that survives its own endpoint", () => {
	// "minimal" was the value for a year and every one of those requests was a 400 on the
	// model we ship as translator — the probe then retried with no level, which on that
	// endpoint means thinking: 7064 reasoning chars, 14.1 s for a 600-char payload.
	assert.equal(translateReasoning(), "low", "default is a level both gpustack endpoints accept and answer");
	process.env.PI_TRANSLATOR_TRANSLATE_REASONING = "";
	assert.equal(translateReasoning(), "", "an endpoint that wants no level named can be pinned to silence (the siemens gateway class)");
	process.env.PI_TRANSLATOR_TRANSLATE_REASONING = "none";
	assert.equal(translateReasoning(), "none", "and any other accepted name is pass-through, not a lookup we can get wrong");
	delete process.env.PI_TRANSLATOR_TRANSLATE_REASONING;
});

t("formulate prompt: re-derive, invent nothing, header, no monologue", () => {
	const p = buildFormulatePrompt("", null);
	assert.ok(/Re-derive/i.test(p) && /keep every fact/i.test(p), "re-derivation is asked for; forbidding verbatim sentences was measured (61% vs 31%) and rejected by the owner: copying a sentence is not a defect");
	assert.ok(/Never describe the DRAFT/i.test(p), "field report: the model wrote 'Der vorliegende Entwurf behandelt keinen…' — meta commentary about the draft, which differsFromSource cannot catch (skipped in formulate mode, R6)");
	// The same class at its worst: handed a 162-char PREAMBLE as the answer ("Let me get real
	// numbers first"), the shipped model meta-commented in 6 of 9 deliveries and printed our
	// own label in 3 ("Der DRAFT enthält keine faktischen Informationen"). After the line
	// below: 0 of 8 on the identical input.
	assert.ok(/labels we put on the text/i.test(p), "QUESTION/DRAFT are delimiters, never content, and a draft that announces itself is still rendered");
	assert.ok(/do not judge it/i.test(p), "the refusal-about-the-draft class has to be refused in the prompt, since no guard can tell it from a free translation");
	assert.ok(!/written by the agent in English/i.test(p), "the DRAFT shows the model what language it is in; naming it wastes a line (owner)");
	assert.ok(!/drifted/i.test(p), "same reason");
	assert.ok(/Add nothing that is not in the DRAFT/i.test(p), "the only defence against manufactured filler (docs/06 R6)");
	assert.ok(/First line: the name of the language/i.test(p), "must ask for the header line");
	assert.ok(/no comments about translating/i.test(p), "must close the Latin↔Latin meta-commentary hole the differsFromSource skip opens");
	assert.ok(/byte-identical/i.test(p) && /\[n\]|placeholder/i.test(p), "masking contract still stated");
});

t("promptAppend reaches the shipped formulate prompt", () => {
	const p = buildFormulatePrompt("\nStyle rules from the user:\nUse du.", null);
	assert.ok(p.includes("Use du."), "user style rules are appended verbatim");
	assert.ok(p.indexOf("Style rules") > p.indexOf("First line"), "appended after the contract, not replacing it");
});

/* worker-side system-prompt guideline (thinking + drafting language) */
t("workingGuideline names language + thinking, minimal form", () => {
	const s = workingGuideline("English");
	assert.ok(/thinking/i.test(s), "must cover internal thinking");
	assert.ok(s.startsWith("Respond in English"), "must name the working language");
	assert.ok(s.length < 220, "owner decision 2026-11-17: minimal form, no defensive clauses");
	assert.ok(!/\bdu\b/.test(s) && !s.includes("„du"), "language-agnostic: no per-language text shipped");
});

/* F3 mask/restore (§05 placeholder protection) */
t("mask/unmask round-trips protected spans verbatim", () => {
	const src = "Öffne ```bash\nss -tlnp | grep 80\n``` und `netstat`, siehe https://example.com/a?x=1 und /home/demo/file.ts";
	const { masked, spans } = maskProtected(src);
	assert.ok(!masked.includes("ss -tlnp"), "fence body hidden");
	assert.ok(!masked.includes("netstat"), "inline code hidden");
	assert.ok(!masked.includes("example.com"), "URL hidden");
	assert.ok(!masked.includes("/home/demo"), "path hidden");
	assert.ok(masked.includes("Öffne"), "prose stays");
	const back = unmaskProtected(masked, spans);
	assert.ok(back.ok, "identity restore is complete");
	assert.equal(back.text, src, "restored byte-identical");
});

t("unmask names the placeholders it lost, so the model can be told", () => {
	const spans = ["`dockerd`", "/var/run/docker.sock", "`--pid=host`"];
	const dropped = unmaskProtected("talks to ⟦0⟧ over the socket", spans);
	assert.equal(dropped.ok, false);
	assert.deepEqual(dropped.missing, [1, 2], "which two are gone");
	assert.deepEqual(dropped.dups, [], "none repeated");
	const doubled = unmaskProtected("a ⟦0⟧ b ⟦0⟧ c ⟦1⟧ d ⟦2⟧", spans);
	assert.equal(doubled.ok, false);
	assert.deepEqual(doubled.missing, []);
	assert.deepEqual(doubled.dups, [0], "the twin is named");
});

t("unmask fails closed when the translator drops or duplicates a placeholder", () => {
	const { masked, spans } = maskProtected("run `ls` now");
	assert.equal(spans.length, 1);
	assert.equal(unmaskProtected("mach ⟦0⟧ jetzt", spans).ok, true);
	assert.equal(unmaskProtected("mach es jetzt", spans).ok, false, "dropped placeholder → fail");
	assert.equal(unmaskProtected("⟦0⟧ ⟦0⟧", spans).ok, false, "duplicated → fail");
	assert.equal(unmaskProtected("mach es", spans).ok, false, "placeholder vanished from text entirely");
});

t("quoted material — timestamps and „…“ utterances — is masked, prose lines are not", () => {
	// 2026-12-11, both arms despite the prompt rule: qwen shipped a quoted log line as
	// "> 2026-02-11 …" (date mangled 12→02, "> " prefixed), gemma shipped „Zuerz …“.
	// Only the bytes that were actually mangled get frozen. The whole-line forms this
	// replaced froze ENTIRE sentences — an English date-initial or blockquoted line then
	// shipped verbatim inside a German answer and nothing downstream could see it.
	const src = "> warning: battery level below 20%, charge now\nDer Logeintrag zeigt das Problem:\n2026-12-11 09:14:02 ERROR [spc-04] watchdog timeout after 2500 ms\nDas Handbuch sagt „Zuerst die Hauptsicherung löschen, dann das Gehäuse öffnen.“ klar.\nDanach einfach neu starten.";
	const { masked, spans } = maskProtected(src);
	assert.equal(spans.length, 2, `timestamp token + one utterance (${JSON.stringify(spans)})`);
	assert.ok(masked.includes("battery level"), "a blockquote line stays translatable — quoting is formatting, not content (no measured defect needed it)");
	assert.ok(!masked.includes("2026-12-11") && !masked.includes("09:14:02"), "the timestamp that got re-typed is frozen");
	assert.ok(masked.includes("watchdog timeout"), "the rest of a date-initial line stays renderable (review 2026-12-14 MAJOR-3 — the whole-line branch froze it)");
	assert.ok(!masked.includes("Hauptsicherung"), "quoted utterance hidden");
	assert.ok(masked.includes("klar."), "the model's own prose stays renderable");
	assert.ok(masked.includes("einfach neu starten"), "prose after a closing quote is not swallowed");
	const back = unmaskProtected(masked, spans);
	assert.ok(back.ok, "restore is complete");
	assert.equal(back.text, src, "every quote byte-identical");
	// a model that types the quoted bytes instead of reusing their placeholder gave
	// the same answer — refuse only what actually differs (measured 2026-12-11: 20/30
	// gemma rows were correct output rejected for retyped-from-question spans)
	assert.ok(unmaskProtected(masked.replace(/⟦1⟧/, "„Zuerst die Hauptsicherung löschen, dann das Gehäuse öffnen.“"), spans).ok, "retyped bytes are the same bytes");
	assert.ok(unmaskProtected("Hinweis: warning: battery level below 20%, charge now", ["> warning: battery level below 20%, charge now"]).ok, "retyped without the `> ` wrapper — the material is protected, the markdown is the model's to render");
	assert.equal(unmaskProtected(masked.replace(/⟦1⟧/, "„Zuerz die Hauptsicherung löschen, dann das Gehäuse öffnen.“"), spans).ok, false, "a corrupted retype stays a reject");
	// nested and unbalanced quote glyphs. The closing class is greedy to the last glyph
	// on the line, which fixes the truncation a nested quote caused (the tail was left
	// bare for the translator and no guard watched it) at the price of merging two
	// utterances on one line into one span — the bytes between them then ship as written.
	assert.equal(maskProtected("Er sagte „a “b“ c“ und ging.").spans.length, 1, "a nested quote is one span, not a truncated one");
	assert.ok(!maskProtected("Er sagte „a “b“ c“ und ging.").masked.includes("b“ c“"), "no quote tail is left for the translator");
	assert.equal(maskProtected("Er sagt „Hallo.“ und dann „Tschüss.“").spans.length, 1, "shortcut: two utterances on one line merge into one span (the prose between them ships as written); split per-utterance if that class is ever measured");
	assert.deepEqual(maskProtected("„Achtung ohne Schlussglyph").spans, [], "an unbalanced opener stays a prompt wish, not a silent freeze");
	// spans nest (an inline-code copy of a line contains the bare log-line span) — a
	// dropped placeholder must not be counted present because another span's restored
	// text happens to contain its bytes
	const nestSpans = ["`2026-12-11 09:14:02 ERROR [spc-04] watchdog timeout after 2500 ms`", "2026-12-11 09:14:02 ERROR [spc-04] watchdog timeout after 2500 ms"];
	assert.deepEqual(unmaskProtected("die Zeile ⟦0⟧ war es", nestSpans).missing, [1], "⟦1⟧ dropped — its bytes live only inside the restored ⟦0⟧, not in the model's own typing");
	assert.ok(unmaskProtected("die Zeile ⟦0⟧ — 2026-12-11 09:14:02 ERROR [spc-04] watchdog timeout after 2500 ms, zweimal", nestSpans).ok, "typed outside the restored region too — present");
	// the same class through a NUL in the restored bytes: the \u0000-region scan the
	// two-pass build replaced mis-paired here and re-exposed the region (review 2026-12-14)
	assert.deepEqual(unmaskProtected("⟦0⟧", ["pre\u0000post zz", "zz"]).missing, [1], "a NUL inside span 0 must not expose its bytes to the model's-typing scan");
	// a span used once AND also typed by the model: the reader sees it twice. Reported,
	// never rejected — base could not see this at all (the typed copy rescued a missing one)
	{
		const dup = unmaskProtected("Zeile ⟦0⟧ und doch 2026-12-11 09:14:02 nochmal", ["2026-12-11 09:14:02"]);
		assert.ok(dup.ok, "a duplicate is not a loss — the answer still ships");
		assert.deepEqual(dup.typedDups, [0], "and the row says the bytes came twice");
	}
	// review 2026-12-11 m5: protected content that LEGITIMATELY contains a placeholder-
	// looking string (any answer about this extension quotes ⟦0⟧) must not read as a leftover
	{
		const ph = unmaskProtected("Der Platzhalter ist ⟦0⟧ und dann ⟦1⟧", ["`⟦0⟧`", "`ls`"]);
		assert.ok(ph.ok, `restored protected text containing ⟦0⟧ is not a leftover (${JSON.stringify(ph)})`);
		assert.equal(unmaskProtected("⟦0⟧ und ⟦1⟧ und noch ⟦7⟧", ["`a`", "`b`"]).ok, false, "a fabricated out-of-range placeholder in the model's own typing still rejects");
	}
	// review 2026-12-11 MAJOR-2: the forced-mode script relaxation is for foreign targets we can name
	assert.equal(forcedSkipsScriptGuard("English", "English"), false, "target==working is a polish-pin — the CJK leak guard stays on");
	assert.equal(forcedSkipsScriptGuard("German", "English"), true, "a nameable foreign target may legitimately ship a new script");
	assert.equal(forcedSkipsScriptGuard("Deutsch", "English"), true, "a native name for a foreign target gets the relaxation like any other nameable one");
	assert.equal(forcedSkipsScriptGuard("Deutch", "English"), false, "a typo is free text — one typo must not switch the leak guard off (review 2026-12-14)");
	assert.equal(forcedSkipsScriptGuard(null, "English"), false);
});

/* F2 prompt-translation template (§05) */
t("prompt-translate template: NONE contract, no style appends, technical fidelity", () => {
	const s = buildPromptTranslatePrompt("English");
	assert.ok(s.includes("reply with exactly: NONE"));
	assert.ok(s.includes("Never answer the request"));
	assert.ok(s.includes("⟦0⟧"), "placeholder rule present");
	assert.ok(!/\bdu\b/.test(s) && !s.includes("„du"), "no per-language style text in the shipped prompt");
});

t("script-guard extraAllowed licenses the working language for a script-pure question", () => {
	const kana = "ポート競合とは？";
	const en = "What is a port conflict?";
	assert.equal(scriptGuardOk(en, kana, kana), false, "without sample: Latin not in Kana-only evidence");
	assert.equal(scriptGuardOk(en, kana, kana, "a b c d e f g"), true, "working-language sample licenses Latin");
});

/* Latin↔Latin untranslated-output guard */
t("differsFromSource rejects echoed/meta English output, accepts real translations", () => {
	const draft =
		"Kill or reconfigure one of the two processes: find the current holder with ss -tlnp and either stop it or point the new service at a free port.";
	const echo =
		"Kill or reconfigure one of the two processes: find the current holder with ss -tlnp and either stop it or point the new service at a free port. We need translate DRAFT into German because QUESTION is German.";
	assert.equal(differsFromSource(echo, draft), false, "echo+meta shares nearly all words → fail");
	const de =
		"Beende oder konfiguriere einen der beiden Prozesse: Ermittle den aktuellen Inhaber mit ss -tlnp und stoppe ihn oder weise dem neuen Dienst einen freien Port zu.";
	assert.equal(differsFromSource(de, draft), true, "real German translation passes");
	assert.equal(differsFromSource("Yes it is.", "short draft."), true, "tiny source → no signal, pass");
	// regression 2026-10-14: code-dominant draft — tiny prose, a fence full of tokens
	// that are identical by contract, must not be read as "untranslated".
	const fenceDraft = "Use:\n```bash\ncd /srv/app\nsystemctl restart sitop-mcp\njournalctl -u sitop-mcp -f\n```\nThat is all.";
	const fenceDe = "Verwende:\n```bash\ncd /srv/app\nsystemctl restart sitop-mcp\njournalctl -u sitop-mcp -f\n```\nDas war's.";
	assert.equal(differsFromSource(fenceDe, fenceDraft), true, "correct output of a code-dominant draft passes");
	// known limit of the prose comparison: that draft has 4 prose words, below the
	// 8-word signal floor, so a verbatim echo of it is not judgeable here.
});

// Regression (review finding #2): multimodal block ORDER must survive the
// text swap — "image, question, image" must not become "question, images".
t("replaceText keeps multimodal block order", () => {
	const blocks = [
		{ type: "image", data: "a" },
		{ type: "text", text: "original question" },
		{ type: "image", data: "b" },
		{ type: "text", text: "second text block (merged away)" },
	];
	const out = replaceText(blocks, "übersetzt");
	assert.deepEqual(
		out.map((b: any) => [b.type, b.type === "text" ? b.text : b.data]),
		[["image", "a"], ["text", "übersetzt"], ["image", "b"]],
		"first text block replaced in place, extras dropped, image positions kept",
	);
	const noText = replaceText([{ type: "image", data: "a" }], "x");
	assert.equal(noText.length, 2, "content without text block → text appended");
});

/* ---------- F4 (docs/06): always-on formulation, header carries the language ---------- */

t("workingGuideline no longer promises a translated input", () => {
	const g = workingGuideline("English");
	assert.ok(!/translated (into|to)\b/i.test(g), "prompt translation is gone — the guideline must not lie about it");
	assert.ok(/translation layer/i.test(g), "the delivery layer is named");
	assert.ok(/final message/i.test(g), "the layer owns the final message, the agent the work");
});

t("withReminder: only at a user-message tail, once per turn", () => {
	const userMsgs = [{ role: "user", content: "hallo" }];
	const out = withReminder(userMsgs, "English");
	assert.equal(out.length, 2);
	assert.deepEqual(out[1], { role: "user", content: "Answer in English, as usual." });
	assert.equal(userMsgs.length, 1, "input array not mutated");
	// mid-loop and machine-triggered tails must NOT get the reminder —
	// repeated tails made the model read it as user insistence and escape
	// the layer via fenced code blocks (owner report 2026-11-17)
	for (const tail of [[{ role: "assistant", content: "hi" }], [{ role: "toolResult", content: "ok" }], [{ role: "custom", content: "delegation_result" }], []]) {
		const ref = withReminder(tail, "English");
		assert.equal(ref, tail, `same array (no append) for tail role ${tail[0]?.role ?? "empty"}`);
	}
});

t("parseLanguageName accepts only a name", () => {
	assert.deepEqual(parseLanguageName("NONE", "English"), { kind: "working" });
	assert.deepEqual(parseLanguageName("German", "English"), { kind: "lang", name: "German" });
	assert.deepEqual(parseLanguageName("german.", "English"), { kind: "lang", name: "German" }, "case + trailing dot");
	assert.deepEqual(parseLanguageName("de", "English"), { kind: "lang", name: "German" }, "operator code table shared");
	assert.deepEqual(parseLanguageName("German", "german"), { kind: "working" }, "naming the working language is working");
	assert.deepEqual(parseLanguageName("This is German, obviously", "English"), { kind: "fail" }, "a chatty answer is not a name");
	assert.deepEqual(parseLanguageName("", "English"), { kind: "fail" });
});

t("splitLanguageHeader never loses the answer", () => {
	assert.deepEqual(splitLanguageHeader("German\nHallo zusammen."), { lang: "German", text: "Hallo zusammen." });
	const noHeader = splitLanguageHeader("Hallo zusammen, hier die Antwort.");
	assert.equal(noHeader.lang, null);
	assert.equal(noHeader.text, "Hallo zusammen, hier die Antwort.", "a model that skipped the header keeps its answer");
	const headerIsText = splitLanguageHeader("Here is the translation:\nHallo.");
	assert.equal(headerIsText.lang, null);
	assert.equal(headerIsText.text, "Here is the translation:\nHallo.", "an unparseable first line is treated as content, not swallowed (R2)");
	assert.deepEqual(splitLanguageHeader("German"), { lang: null, text: "German" }, "a bare name with no body is content, and the caller rejects empty");
});

t("the header line never survives into the delivered text", () => {
	const { lang, text } = splitLanguageHeader("German\nDas Depot ist sauber.");
	assert.equal(lang, "German");
	assert.ok(!/\bGerman\b/.test(text), "no language-name line in what the user reads");
});

t("noop detection is normalised equality, not a similarity threshold", () => {
	assert.equal(normText("  Das\nist\tgut. "), normText("Das ist gut."));
	assert.notEqual(normText("Das ist gut."), normText("Das ist gut!"), "one edit is not a noop — a % threshold would reject light reformulation");
});

t("the 5-minute ceiling belongs to formulate mode only", () => {
	const saved = process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS;
	delete process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS;
	try {
		assert.equal(callCeilingMs(true), 300_000, "formulate: five minutes — the model retypes the whole answer");
		assert.equal(callCeilingMs(false), 180_000, "summaries get 3 min: the real compaction summary is 20 342 chars and needs 119 s complete at reasoning low");
		process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS = "40";
		assert.equal(callCeilingMs(true), 40, "the test seam wins over both");
		assert.equal(callCeilingMs(false), 40);
	} finally {
		if (saved === undefined) delete process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS;
		else process.env.PI_TRANSLATOR_CALL_TIMEOUT_MS = saved;
	}
});

t("ratioOf reports prose growth for the invented-filler metric", () => {
	assert.equal(ratioOf("Der Satz ist kurz.", "Der Satz ist kurz."), 1, "unchanged prose ratios 1.0");
	assert.ok(ratioOf("Der Satz ist kurz und wird hier lang und lang.", "Der Satz ist kurz.") > 1.5, "padding shows up as growth (R7 M5)");
	assert.ok(ratioOf("", "Der Satz ist kurz.") < 0.1, "empty output ratios near zero, so the floor guard bites");
});

t("lengthOk ceiling is a parameter: formulation gets room, truncation never does", () => {
	const draft = "x".repeat(200);
	assert.ok(lengthOk("y".repeat(300), draft, 4), "a 1.5× reformulation passes in formulate mode");
	assert.ok(lengthOk("y".repeat(700), draft, 4), "up to the 4× cap");
	assert.ok(!lengthOk("y".repeat(900), draft, 4), "beyond the cap is refused — the ceiling is never deleted (R6)");
	assert.ok(!lengthOk("y".repeat(40), draft, 4), "a 0.2× truncation fails the floor in any mode");
});

t("the formulation prompt keeps the quoted-material rule (2026-12-11)", () => {
	// Code, paths and URLs are masked in code; a `>` blockquote or a quoted utterance
	// is not, so without this line the model renders someone else's words too. Measured
	// on a log-line + „…“ draft: maskProtected returned 0 spans.
	const p = buildFormulatePrompt("", "German");
	assert.match(p, /someone else's words[\s\S]*byte-identical/, "quoted material is named as content to reproduce");
});

t("sharedWordShare separates a paraphrase of the draft from a translation of it", () => {
	const draft = "The reliability layer acknowledges every segment and retransmits lost ones, so the byte stream arrives intact.";
	// same English, lightly edited — the failure the guards used to call a translation
	assert.ok(sharedWordShare(draft, "The reliability layer acknowledges each segment and retransmits any lost segment, so the byte stream arrives intact.") >= 0.6, "an edited copy keeps most of the draft's words");
	assert.ok(sharedWordShare(draft, "Die Zuverlässigkeitsschicht bestätigt jedes Segment und sendet verlorene erneut, damit der Byte-Strom heil ankommt.") <= 0.3, "a real translation shares almost none");
	assert.equal(sharedWordShare("text mit wörtern", ""), 0, "empty output has no words to share");
	assert.equal(sharedWordShare("```python\nimport csv\n```", "```python\nimport csv\n```"), 0, "code is not prose — a code answer must not read as a copy");
});

t("wrongLanguage rejects only a known claim that is not the target", () => {
	assert.equal(wrongLanguage("German", "German"), false, "the target is allowed");
	assert.equal(wrongLanguage("English", "English"), false, "target == working (an English-reading user) is legit, not a defect");
	assert.equal(wrongLanguage("English", "German"), true, "the silent-English class: we owe German, it says English");
	assert.equal(wrongLanguage("german", "DE"), false, "case and the two-letter form normalise to the same name");
	assert.equal(wrongLanguage("Bayerisch", "English"), false, "a claim name we cannot interpret must not reject — a naming accident is not a defect");
	assert.equal(wrongLanguage("Python", "English"), false, "'lang: Python' on a code answer stays deliverable");
	assert.equal(wrongLanguage("English", null), false, "no target (auto mode) — never guess, never reject");
	assert.equal(wrongLanguage(null, "German"), false, "a missing header is not evidence");
	assert.equal(wrongLanguage("English", "Deutch"), false, "an un-nameable target must not reject EVERY answer forever (review 2026-12-14)");
	// "Deutsch" is not a typo, it is German in German — and a sticky target is built from
	// the model's own header, so the header's language has to be understood (32/318 rows)
	assert.equal(canonicalLangName("Deutsch"), "German", "a native name canonicalises");
	assert.equal(wrongLanguage("Deutsch", "English"), true, "and a claim in its own language is understood, not waved through");
	assert.equal(wrongLanguage("English", "Deutsch"), true, "a sticky target named in its own language still gets the guard");
	assert.equal(wrongLanguage("English", "Romanian"), false, "a real language outside the name table stays deliverable");
	assert.equal(wrongLanguage("Englisch", "German"), true, "a claim named in its own language is understood on the claim side too");
});

console.log(`pi-translator.test.ts: ${n} tests passed`);
