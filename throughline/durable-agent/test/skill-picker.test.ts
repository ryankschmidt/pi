import assert from "node:assert/strict";
import { test } from "node:test";
import { pickerResponse } from "../src/skill-policy.ts";

test("picker and model retire the same names without changing unrelated RPC traffic", () => {
	const raw = ' {"type":"response","command":"get_state","data":{"name":"skill:writing-plans"}}';
	assert.equal(pickerResponse(raw), raw);
	const command = { name: "skill:writing-plans", source: "skill", sourceInfo: { path: "/project/writing-plans/SKILL.md" } };
	const other = { ...command, name: "skill:another" };
	const prompt = { ...command, source: "prompt" };
	const answer = JSON.parse(pickerResponse(JSON.stringify({ type: "response", command: "get_commands", success: true, id: "42", data: { commands: [command, other, prompt] } })));
	assert.deepEqual(answer.data.commands, [other, prompt]);
	assert.equal(answer.id, "42");
});
