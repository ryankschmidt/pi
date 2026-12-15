// Source and built program tests in agent.test.ts cover delivery to a provider; these isolate selection and origin.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import { automatic, decideSkill, retired } from "../src/skill-policy.ts";
import { requestedCommands, requestedSection, selectForRequest, skillSection } from "../src/skill-request.ts";

const commits = "Break this work down into incremental commits on top of each other. We dont want anything too small, but we dont want one mega commit either. We want to prioritize each commit shipping incremental work that is reviewable.";

test("request syntax from real conversations; examples, negation, partial names and prose do not opt in", () => {
	// Typography E497, version pin E428, strategic advice E418, remix E678. Extra forms are near-miss variants.
	for (const [text, expected] of [
		[commits, []], ["Run $ryan-command-layer don’t guess", ["ryan-command-layer"]],
		["ok yes, run $strategic-prompt-advisor  and write this prompt to a fresh opus", ["strategic-prompt-advisor"]],
		["/plan-pipeline repair the REC plan", ["plan-pipeline"]], ["/skill:plan-pipeline check", ["plan-pipeline"]],
		["$plan-pipeline and $skill-run-kit", ["plan-pipeline", "skill-run-kit"]],
		["Would /plan-pipeline help?", []], ["`$plan-pipeline` and “$plan-pipeline”", []],
		["Do not run $plan-pipeline", []], ["Do not use $plan-pipeline or $agent-eyes.", []],
		["[quoted](t3-citation://v1/x?text=$plan-pipeline)\n> run $agent-eyes", []],
		["$plan-pipeline.extra", ["plan-pipeline.extra"]], ["````\nrun $plan-pipeline\n````", []],
	] as const) assert.deepEqual([...requestedCommands(text)], expected, text);
});

test("source, loaded location and invocation flag all matter; no automatic admission by name", t => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "selection-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "src/skills");
	const write = (p: string, s: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };
	for (const name of [...automatic.keys(), ...retired, "plan-pipeline", "new-skill"]) {
		const s = `---\nname: ${name}\ndescription: Use for any task.\n---\nkeep`;
		write(join(dir, name, "SKILL.md"), s);
		write(join(root, "vault/01_Projects/workbench/skills", name, "SKILL.md"), s);
	}
	const all = loadSkills({ cwd: root, agentDir: root, skillPaths: [dir], includeDefaults: false }).skills;
	assert.equal(all.length, automatic.size + retired.size + 2);
	for (const skill of all) {
		const decision = decideSkill(skill, root);
		const name = skill.name;
		if (retired.has(name)) {
			assert.equal(decision.route, "retired");
			assert(!skillSection([skill]).includes(skill.filePath));
		} else {
			assert.equal(decision.route, automatic.has(name) ? "automatic" : "explicit");
			assert.equal(decideSkill({ ...skill, disableModelInvocation: true }, root).route, "explicit");
			const section = skillSection([{ ...skill, disableModelInvocation: true }]);
			assert(!requestedSection(section, commits).includes(skill.filePath));
			assert(requestedSection(section, `$${name} ${commits}`).includes(skill.filePath));
			assert(!requestedSection(section, `\`$${name}\` ${commits}`).includes(skill.filePath));
			assert(!requestedSection(section, `$${name}-extra`).includes(skill.filePath));
			writeFileSync(skill.filePath, "stale");
			assert.equal(decideSkill(skill, root).route, "withheld");
			if (automatic.has(name)) assert.equal(decideSkill({ ...skill, filePath: join(root, "project", name) }, root).route, "withheld");
		}
	}
});

test("a provider request drops older catalogs, not messages or another section", () => {
	const old: Message = { role: "system", timestamp: 1, content: "", sections: { skills: "old writing-plans", rules: "retain" } };
	const earlier: Message = { role: "user", content: "$plan-pipeline", timestamp: 2 };
	const current: Message = { role: "user", content: [{ type: "text", text: commits }], timestamp: 3 };
	const live: Message = { role: "system", timestamp: 4, content: "", sections: { skills: "<skills>current<available_commands><command><name>plan-pipeline</name><location>/plan</location></command></available_commands></skills>" } };
	const selected = selectForRequest([old, earlier, current, live]);
	assert.deepEqual(selected[0], { ...old, sections: { rules: "retain" } });
	assert.equal(selected[1], earlier);
	assert.equal(selected[2], current);
	assert.deepEqual(selected[3], { ...live, sections: { skills: "<skills>current</skills>" } });
	assert.equal(old.sections?.skills, "old writing-plans");
});
