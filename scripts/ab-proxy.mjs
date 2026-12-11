// Logging proxy for A/B runs: forward to the real endpoint and record what pi
// actually sent — reasoning_effort and max_completion_tokens are the two fields
// this extension's claims rest on — and whether reasoning_content came back.
//
//   node scripts/ab-proxy.mjs run5/proxy.jsonl &
//   PT_UPSTREAM=https://gpustack.access.sharc.siemens.com/v1 PT_PORT=18081 \
//     PT_MODELS=~/.pi/agent/models.json node scripts/ab-proxy.mjs run5/proxy.jsonl
//
// Point pi at it with a provider whose baseUrl is http://127.0.0.1:<port>/v1, or
// with PT_MODEL_REWRITE to reuse an existing model row under another id (that is
// how the "gemma with endpoint-default thinking" arm was measured without editing
// models.json). Logs one JSON line per call; never logs the key or the prompt.
import http from "node:http";
import https from "node:https";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

const PORT = Number(process.env.PT_PORT ?? 18081);
const UP = new URL(process.env.PT_UPSTREAM ?? "https://gpustack.access.sharc.siemens.com/v1");
const MODELS = process.env.PT_MODELS ?? `${homedir()}/.pi/agent/models.json`;
const REWRITE = process.env.PT_MODEL_REWRITE ? JSON.parse(process.env.PT_MODEL_REWRITE) : null; // {"sent":"real"}
const KEY = process.env.PT_KEY ?? JSON.parse(readFileSync(MODELS.replace(/^~(?=\/|$)/, homedir()), "utf8")).providers[UP.hostname.split(".")[0]].apiKey;
// Phase-B timeout probe: accept then stall the calls matching this regex (the
// translate direction carries "USER REQUEST"), never forwarding them. With
// PT_STALL_MS above the 25 s ceiling, only pi-ai's own timeoutMs can end the call.
const STALL_MS = process.env.PT_STALL_MS ? Number(process.env.PT_STALL_MS) : 0;
const STALL_MATCH = process.env.PT_STALL_MATCH ? new RegExp(process.env.PT_STALL_MATCH) : /USER REQUEST/;
const LOG = process.argv[2];
if (!LOG) {
	console.log("usage: node scripts/ab-proxy.mjs <log.jsonl>");
	process.exit(2);
}

http
	.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const t0 = Date.now();
			let sent = {};
			try { sent = JSON.parse(body); } catch {}
			let wire = body;
			for (const [from, to] of Object.entries(REWRITE ?? {})) wire = wire.split(`"${from}"`).join(`"${to}"`);
			if (STALL_MS && STALL_MATCH.test(body)) {
				let closed = false;
				res.on("close", () => {
					closed = true; // the client gave up before STALL_MS — the wire fact the timeout check records
					appendFileSync(LOG, JSON.stringify({ ms: Date.now() - t0, model: sent.model, kind: "STALL", stalled: true, status: "client-abandoned" }) + "\n");
				});
				setTimeout(() => {
					if (closed) return;
					appendFileSync(LOG, JSON.stringify({ ms: Date.now() - t0, model: sent.model, kind: "STALL", stalled: true, status: "served-502" }) + "\n");
					try { res.writeHead(502).end("{}"); } catch {}
				}, STALL_MS);
				return;
			}
			const up = https.request(
				{
					hostname: UP.hostname,
					port: UP.port || (UP.protocol === "https:" ? 443 : 80),
					path: UP.pathname.replace(/\/$/, "") + req.url.replace(/^\/v1/, ""),
					method: "POST",
					headers: { "content-type": "application/json", "content-length": Buffer.byteLength(wire), authorization: `Bearer ${KEY}` },
				},
				(r) => {
					let raw = "";
					res.writeHead(r.statusCode, { "content-type": r.headers["content-type"] || "application/json" });
					r.on("data", (c) => { raw += c; res.write(c); });
					r.on("end", () => {
						const grab = (field) => [...raw.matchAll(new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, "g"))].map((m) => m[1]).join("");
						const usage = [...raw.matchAll(/"usage"\s*:\s*(\{[^}]*\})/g)].pop();
						appendFileSync(
							LOG,
							JSON.stringify({
								ms: Date.now() - t0,
								model: sent.model,
								kind: /formulation layer|Translate the DRAFT/.test(body) ? "TRANSLATE" : /tools/.test(body) ? "worker" : "other",
								effort: sent.reasoning_effort ?? "(absent)",
								max_tokens: sent.max_completion_tokens ?? sent.max_tokens ?? "(absent)",
								status: r.statusCode,
								thinking_chars: grab("reasoning_content").length + grab("reasoning").length,
								text_chars: grab("content").length,
								usage: usage ? usage[1] : null,
							}) + "\n",
						);
						res.end();
					});
				},
			);
			up.on("error", (e) => {
				appendFileSync(LOG, JSON.stringify({ model: sent.model, error: String(e) }) + "\n");
				try { res.writeHead(502).end("{}"); } catch {}
			});
			up.end(wire);
		});
	})
	.listen(PORT, "127.0.0.1", () => console.log(`proxy on 127.0.0.1:${PORT} → ${UP.origin}`));
