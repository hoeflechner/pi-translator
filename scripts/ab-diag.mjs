// Diagnostic: one prompt through real pi rpc with only this extension loaded,
// every event and the child's stderr recorded. Used to find why the box produced
// no audit rows on 2026-12-11.
import { spawn } from "node:child_process";
import { writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const ext = process.argv[2];
const out = process.argv[3] ?? "preflight/diag";
mkdirSync(dirname(out) || ".", { recursive: true });
writeFileSync(out + ".events.txt", "");
writeFileSync(out + ".err.txt", "");
const child = spawn(
	process.env.PI_BIN ?? "pi",
	["--mode", "rpc", "--approve", "--no-mcp", "--no-session", "--no-extensions", ...(process.env.NO_TOOLS === "1" ? ["--no-tools"] : []), "-e", ext],
	{
		stdio: ["pipe", "pipe", "pipe"],
		cwd: process.env.PWD,
		env: { ...process.env, PI_TRANSLATOR_MODEL: process.env.PI_TRANSLATOR_MODEL ?? "gpustack/qwen3.8-flash-next", PI_TRANSLATOR_LOG: process.env.PI_TRANSLATOR_LOG ?? (out + ".jsonl"), PI_TRANSLATOR_DEBUG: "1" },
	},
);
child.stdout.on("data", (b) => appendFileSync(out + ".events.txt", b));
child.stderr.on("data", (b) => appendFileSync(out + ".err.txt", b));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(8000);
child.stdin.write(JSON.stringify({ id: "d1", type: "prompt", message: "Nenne drei Unterschiede zwischen TCP und UDP als Stichpunkte." }) + "\n");
for (let w = 0; w < Number(process.env.WAIT_S ?? 100); w++) await sleep(1000);
child.stdin.end();
child.kill("SIGTERM");
console.log("wrote", out + ".events.txt", out + ".err.txt", process.env.PI_TRANSLATOR_LOG ?? out + ".jsonl");
