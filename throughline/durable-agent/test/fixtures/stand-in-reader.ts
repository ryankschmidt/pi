// A stand-in for the handoff reader (tools/handoff-reader), for the tests of Live Ledger's compaction step. It is a
// real script the add-on starts the way it starts the real reader (the node that runs the program, the script's path,
// the reader's arguments), so the tests cover the child process, its limit and its files. It records what it was given
// in `reader-calls.jsonl` beside itself and answers as `reader-control.json` says: `ok` writes a small reading with one
// index row per message of the file it was given, `fail` exits 3 with the real reader's kind of line, `slow` waits `ms` first. No model is called.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SCRIPT = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const one = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const control = existsSync(join(here, "reader-control.json")) ? JSON.parse(readFileSync(join(here, "reader-control.json"), "utf8")) : { mode: "ok" };
const facts = JSON.parse(readFileSync(one("--turn-facts"), "utf8"));
const lines = readFileSync(one("--transcript"), "utf8").trim().split("\\n").map((line) => JSON.parse(line));
appendFileSync(join(here, "reader-calls.jsonl"), JSON.stringify({ args, note: one("--account") ? readFileSync(one("--account"), "utf8") : null, facts, lines }) + "\\n");
if (control.mode === "fail") { process.stderr.write("ERROR: pi model call failed on pass 1 (exit 1): not signed in\\n"); process.exit(3); }
if (control.mode === "slow") await new Promise((resolve) => setTimeout(resolve, control.ms ?? 60000));
const out = one("--out-dir");
mkdirSync(join(out, "session-md"), { recursive: true });
const users = lines.filter((line) => line.type === "message" && line.message.role === "user");
writeFileSync(join(out, "Reentry.md"), "# " + one("--title") + "\\n\\n## Resume here — as of the last visible turn\\n\\n### What this thread owes at the cutoff\\nA reading of " + users.length + " turns by the stand-in reader.\\n\\n## Turn index\\n" + users.map((user, i) => (i + 1) + ". **" + (facts["E" + user.id]?.speaker ?? "no fact") + ", E" + user.id + "** — about turn " + (i + 1)).join("\\n") + "\\n");
writeFileSync(join(out, "Reader-Run.json"), JSON.stringify({ model: "stand-in", effort: "none", turns: users.length, first_turn: "E" + users[0].id, last_turn: "E" + users.at(-1).id, passes: [{}], continues_from: args.includes("--continues") ? "E" + users[0].id : null }));
writeFileSync(join(out, "Reader-Prompt-Pass-1.txt"), "what the stand-in reader was sent\\n");
writeFileSync(join(out, "Reader-Answers.json"), "{}");
if (args.includes("--continues")) writeFileSync(join(out, "Checked-Against-The-Last-Compaction.md"), "the stand-in reader's check of " + (users.length - 1) + " later turns against the message of the last compaction\\n");
`;

export type ReaderCall = { args: string[]; note: string | null; facts: Record<string, { speaker: string; from: string | null }>; lines: { type: string; id?: string; message?: { role: string; content: unknown } }[] };

/** The stand-in reader in `dir` (written when it is not there yet): its path, how it answers from now on, and what it was given. */
export function standInReader(dir: string) {
	const path = join(dir, "stand-in-reader.mjs");
	if (!existsSync(path)) writeFileSync(path, SCRIPT);
	return {
		path,
		control: (control: { mode: "ok" | "fail" | "slow"; ms?: number }): void => writeFileSync(join(dir, "reader-control.json"), JSON.stringify(control)),
		calls: (): ReaderCall[] => (existsSync(join(dir, "reader-calls.jsonl")) ? readFileSync(join(dir, "reader-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as ReaderCall) : []),
	};
}
