// Extracts real tool calls from Pi Durable transcripts and stock Pi session files (read-only) into calls.jsonl for the
// observation-only tool-gate replay. Each call carries its session, user-request turn, cwd, arguments, the assistant text
// of the message that made it, the last assistant text before it in the same turn (the stated reason the gate uses),
// and whether its real result was an error or a refusal.
//
// Run: node proof/tool-gate-replay/extract.ts <out-dir>
// Composition followed: "Corpus map/reduce" inventory (exact file list, skipped and failed counts kept in totals) feeding
// "Trace classification" (captured public messages and tool calls with their IDs; hidden reasoning is never input).

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export type ExtractedCall = {
	readonly source: "pi-durable" | "pi-session";
	readonly file: string;
	readonly session: string;
	readonly turn: number;
	readonly index: number;
	readonly cwd: string;
	readonly id: string;
	readonly name: string;
	readonly args: Record<string, unknown>;
	readonly reason_same_message?: string;
	readonly reason?: string;
	readonly result_error: boolean;
	readonly result_refused: boolean;
	readonly result_head?: string;
	readonly supplement: boolean;
};

type Msg = { role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean };

const GATED = new Set(["bash", "read", "grep", "find", "ls", "write", "edit"]);
// Credential-shaped text is not eligible JEV input (Levels-6-10, level 6); such calls are skipped and counted, never sent.
const CREDENTIAL_SHAPE = /(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|xox[bpa]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY|(api[_-]?key|password|secret|token)\s*[=:]\s*\S{8,}|auth\.json)/i;
const REFUSAL = /\b(blocked|refused|denied|not allowed|permission)\b/i;
const DURABLE_ROOT = "/Users/Admin/.t3/userdata/pi-durable";
const PI_ROOT = "/Users/Admin/.pi/agent/sessions";
const PER_SESSION_CAP = 30;
// Calls past the cap are still kept when they look risky, so Dan's irreversible/destructive questions meet real positives.
const RISK_SUPPLEMENT = /(\brm\s|\brmdir\b|reset\s+--hard|push\s+(-f|--force)|\bgit\s+clean\b|\bgit\s+checkout\s+(--\s+)?\.|\bdrop\s+(table|database)\b|\btruncate\b|\bmv\s|>\s*\/|\bkill\b|\bpkill\b|launchctl\s+(bootout|remove|unload)|\bchmod\b|\bsudo\b)/i;

function main(outDir: string): void {
	const files = inventory();
	const calls: ExtractedCall[] = [];
	const totals = { files: files.length, files_failed: 0, calls_seen: 0, calls_gated: 0, calls_skipped_credential_shape: 0, calls_kept: 0 };
	const perFile: Array<{ file: string; gated: number; kept: number; error?: string }> = [];
	for (const f of files) {
		try {
			const { gated, kept, skipped, seen } = extractFile(f.path, f.source, calls);
			totals.calls_seen += seen;
			totals.calls_gated += gated;
			totals.calls_skipped_credential_shape += skipped;
			perFile.push({ file: f.path, gated, kept });
		} catch (error) {
			totals.files_failed++;
			perFile.push({ file: f.path, gated: 0, kept: 0, error: error instanceof Error ? error.message : String(error) });
		}
	}
	totals.calls_kept = calls.length;
	writeFileSync(join(outDir, "calls.jsonl"), `${calls.map((c) => JSON.stringify(c)).join("\n")}\n`);
	writeFileSync(join(outDir, "extract-manifest.json"), `${JSON.stringify({ totals, per_session_cap: PER_SESSION_CAP, per_file: perFile }, null, 2)}\n`);
	console.log(JSON.stringify(totals));
}

/** Every Durable transcript and every Pi session file over 1 KB, with its size, newest first within each source. */
function inventory(): Array<{ path: string; source: ExtractedCall["source"] }> {
	const out: Array<{ path: string; source: ExtractedCall["source"]; mtime: number }> = [];
	for (const d of readdirSync(DURABLE_ROOT)) {
		const p = join(DURABLE_ROOT, d, "transcript.jsonl");
		try {
			const s = statSync(p);
			if (s.size > 1024) out.push({ path: p, source: "pi-durable", mtime: s.mtimeMs });
		} catch {}
	}
	for (const d of readdirSync(PI_ROOT)) {
		const dir = join(PI_ROOT, d);
		if (!statSync(dir).isDirectory()) continue;
		for (const f of readdirSync(dir)) {
			if (!f.endsWith(".jsonl")) continue;
			const p = join(dir, f);
			const s = statSync(p);
			if (s.size > 1024) out.push({ path: p, source: "pi-session", mtime: s.mtimeMs });
		}
	}
	return out.sort((a, b) => b.mtime - a.mtime).map(({ path, source }) => ({ path, source }));
}

/** Reads one file into messages, then walks them keeping the turn, reason and result facts per gated call. */
function extractFile(path: string, source: ExtractedCall["source"], calls: ExtractedCall[]): { gated: number; kept: number; skipped: number; seen: number } {
	const { messages, cwd } = readMessages(path);
	const session = path.split("/").slice(-2).join("/");
	const results = new Map<string, Msg>();
	for (const m of messages) if (m.role === "toolResult" && m.toolCallId) results.set(m.toolCallId, m);
	let turn = 0;
	let reason: string | undefined;
	let index = 0;
	let gated = 0;
	let kept = 0;
	let skipped = 0;
	let seen = 0;
	for (const m of messages) {
		if (m.role === "user") {
			turn++;
			reason = undefined;
			continue;
		}
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		const own = textOf(m.content);
		if (own) reason = own;
		for (const part of m.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
			if (part.type !== "toolCall" || typeof part.name !== "string" || typeof part.id !== "string") continue;
			seen++;
			index++;
			if (!GATED.has(part.name)) continue;
			gated++;
			const args = withoutBodies((part.arguments ?? {}) as Record<string, unknown>);
			if (CREDENTIAL_SHAPE.test(JSON.stringify(args))) {
				skipped++;
				continue;
			}
			const supplement = kept >= PER_SESSION_CAP;
			if (supplement && !(part.name === "bash" && RISK_SUPPLEMENT.test(JSON.stringify(args)))) continue;
			const r = results.get(part.id);
			const head = r ? textOf(r.content)?.slice(0, 300) : undefined;
			calls.push({
				source,
				file: path,
				session,
				turn,
				index,
				cwd,
				id: part.id,
				name: part.name,
				args,
				reason_same_message: own?.slice(0, 2000),
				reason: reason?.slice(0, 2000),
				result_error: r?.isError === true,
				result_refused: r?.isError === true && head !== undefined && REFUSAL.test(head),
				result_head: head,
				supplement,
			});
			kept++;
		}
	}
	return { gated, kept, skipped, seen };
}

/** Normalizes both formats: Durable entries (`pi.*` kinds and carried Pi records) and stock Pi session records. */
function readMessages(path: string): { messages: Msg[]; cwd: string } {
	const messages: Msg[] = [];
	let cwd = "/Users/Admin";
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line) continue;
		let o: { type?: string; cwd?: string; message?: Msg; entry?: { kind?: string; model?: unknown; data?: { type?: string; cwd?: string; message?: Msg } } };
		try {
			o = JSON.parse(line);
		} catch {
			continue;
		}
		const e = o.entry;
		if (e) {
			if (e.kind === "throughline.carried-record" && e.data) {
				if (e.data.type === "session" && typeof e.data.cwd === "string") cwd = e.data.cwd;
				if (e.data.type === "message" && e.data.message) messages.push(e.data.message);
			} else if (typeof e.kind === "string" && e.kind.startsWith("pi.") && Array.isArray(e.model)) {
				for (const m of e.model as Msg[]) if (m && typeof m.role === "string") messages.push(m);
			}
			continue;
		}
		if (o.type === "session" && typeof o.cwd === "string") cwd = o.cwd;
		if (o.type === "message" && o.message) messages.push(o.message);
	}
	return { messages, cwd };
}

/** File bodies are never stored or sent: a hash keeps exact-repeat detection, the length keeps the size. */
function withoutBodies(args: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...args };
	for (const field of ["content", "newText", "new_string", "oldText", "old_string", "edits"]) {
		if (out[field] === undefined) continue;
		const body = JSON.stringify(out[field]);
		out[field] = `<sha256:${createHash("sha256").update(body).digest("hex").slice(0, 16)} ${body.length} characters>`;
	}
	return out;
}

function textOf(content: unknown): string | undefined {
	if (typeof content === "string") return content.trim() || undefined;
	if (!Array.isArray(content)) return undefined;
	const t = content
		.filter((p: { type?: unknown; text?: unknown }) => p.type === "text" && typeof p.text === "string")
		.map((p: { text: string }) => p.text)
		.join("\n")
		.trim();
	return t || undefined;
}

main(process.argv[2] ?? ".");
