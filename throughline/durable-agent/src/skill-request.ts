// Store one stable catalog per folder. Send command-only paths only for an explicit current request.
import type { Message } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";
import { automatic, commandKey, decideSkill, type Decision, principles, retired } from "./skill-policy.ts";

export function catalog(discovered: readonly Skill[]) {
	const decisions: Decision[] = [];
	const skills: Skill[] = [];
	for (const skill of discovered) {
		const decision = decideSkill(skill);
		decisions.push(decision);
		if (decision.route === "withheld" || decision.route === "retired") continue;
		skills.push({ ...skill, disableModelInvocation: decision.route === "explicit", description: decision.reason });
	}
	return { skills, decisions };
}

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const start = "<available_commands>";
const end = "</available_commands>";

/** No triggers or descriptions for commands. Admitted isolated workers keep only their controller-approved files. */
export function skillSection(skills: readonly Skill[]): string {
	const permitted = skills.filter(skill => !retired.has(skill.name));
	const commands = permitted.filter(skill => skill.disableModelInvocation);
	const lines = [principles, formatSkillsForPrompt([...permitted], "read").trim(),
		"Use the current catalog only. Do not infer a command from ordinary prose, examples, quoted material, file paths or a different skill's instructions. When the user's message begins with /<name> for a command listed below, or /skill:<name> for any listed skill or command, or names one as $<name>, the form ThroughLine's skill picker inserts, read that file with read before anything else and follow it. The rest of the message is its arguments; where the file says $ARGUMENTS, use that text. An unlisted command is unavailable; do not hunt for a retired copy.",
	];
	if (commands.length) {
		lines.push(start);
		for (const skill of commands) lines.push(`<command><name>${escapeXml(commandKey(skill.name))}</name><location>${escapeXml(skill.filePath)}</location></command>`);
		lines.push(end);
	}
	return lines.join("\n");
}

/** Invocation syntax only. Neither quoted examples nor text returned by a tool can opt a skill in. */
export function requestedCommands(text: string): Set<string> {
	const selected = new Set<string>();
	const slash = /^\s*\/(?:skill:)?([\w.-]+)(?=\s|$)/.exec(text);
	if (slash) selected.add(slash[1]!);
	if (!text.includes("$")) return selected;
	const plain = text.replace(/`{3,}[\s\S]*?(?:`{3,}|$)/g, " ")
		.replace(/`[^`\n]*`|^[ \t]*>.*$|\[[^\[\]\n]*\]\([^\n]*?\)|“[^”]*”|"[^"\n]*"|‘[^’]*’/gm, " ");
	for (const clause of plain.split(/[;!?\n]|\.\s/)) {
		if (/\b(?:do not|don['’]t|never|without|avoid|skip)\s+(?:(?:run|load|use|invoke|open|call)\w*\s+)?\$/i.test(clause)) continue;
		for (const match of clause.matchAll(/(?:^|\s)\$([\w-]+(?:\.[\w-]+)*)(?=$|[\s,:.)])/g)) selected.add(match[1]!);
	}
	return selected;
}

export function requestedSection(section: string, text: string): string {
	const at = section.indexOf(start);
	if (at < 0) return section;
	const close = section.indexOf(end, at);
	if (close < 0) return section.slice(0, at);
	const selected = requestedCommands(text);
	const body = section.slice(at + start.length, close);
	const matched = [...body.matchAll(/<command><name>([^<]+)<\/name><location>[^<]*<\/location><\/command>/g)]
		.filter(match => selected.has(commandKey(match[1]!))).map(match => match[0]);
	return section.slice(0, at) + (matched.length ? [start, ...matched, end].join("\n") : "") + section.slice(close + end.length);
}

/** Edit only this extension's outgoing section. The stored positional history and every user/tool message stay untouched. */
export function selectForRequest(messages: readonly Message[]): readonly Message[] {
	const last = messages.findLastIndex(m => m.role === "system" && m.sections?.skills !== undefined);
	if (last < 0) return messages;
	const user = messages.findLast(m => m.role === "user");
	const text = typeof user?.content === "string" ? user.content : user?.content.map(c => c.type === "text" ? c.text : "").join("\n") ?? "";
	return messages.map((message, i): Message => {
		if (message.role !== "system" || !message.sections?.skills) return message;
		const { skills, ...other } = message.sections;
		return { ...message, sections: i === last ? { ...other, skills: requestedSection(skills, text) } : other };
	});
}

/** Run the same renderer as a real request; verify both the selected locations and the files they point to. */
export function checkSkills(skills: readonly Skill[], decisions: readonly Decision[]) {
	const section = skillSection(skills);
	const actual = (text: string) => {
		const outgoing = selectForRequest([{ role: "system", timestamp: 1, sections: { skills: section }, content: "" }, { role: "user", timestamp: 2, content: text }]);
		return outgoing[0]?.role === "system" ? outgoing[0].sections?.skills ?? "" : "";
	};
	// Real requests: Dec 15 typography E497 and Dec 8 remix E678. Named and quoted controls below are variants.
	const asks = ["Break this work down into incremental commits on top of each other. We dont want anything too small, but we dont want one mega commit either. We want to prioritize each commit shipping incremental work that is reviewable.", "Break this work down into incremental commits on top of each other. We dont want anything too small, but we dont want one mega commit either. We want to prioritize each commit shipping incremental shipping incremental work that is reviewable."];
	const ordinary = actual(asks[0]!);
	const problems: string[] = [];
	for (const key of [...automatic.keys(), "plan-pipeline", "show-me"]) {
		if (!decisions.some(d => d.name === key && (d.route === "automatic" || d.route === "explicit"))) problems.push(`missing or withheld: ${key}`);
	}
	for (const d of decisions) {
		const location = `<location>${escapeXml(d.path)}</location>`;
		const slug = commandKey(d.name);
		const selectable = d.route === "automatic" || d.route === "explicit";
		const named = [`/skill:${slug}`, `/${slug}`, `run $${slug}`];
		const near = [...asks, `Discuss \`$${slug}\``, `Do not run $${slug}`, `$${slug}-suffix`];
		if (near.some(text => actual(text).includes(location) !== (d.route === "automatic")) || named.some(text => actual(text).includes(location) !== selectable)) problems.push(`wrong exposure: ${d.name}`);
	}
	return { ok: !problems.length, problems, decisions, ordinary, asks, checksPerSkill: { named: 3, near: 5 }, withheld: decisions.filter(d => d.route === "withheld").map(d => d.name) };
}
