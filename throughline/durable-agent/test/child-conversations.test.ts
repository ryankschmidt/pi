import assert from "node:assert/strict";
import { test } from "node:test";
import { METHODS, type Method } from "../src/protocol.ts";

// First slice of Durable-Child-Conversations-Design: a delegated task becomes a child conversation owned by a task in
// the parent's store (ConversationRecord.owner), not a separate pi-cp_..._delegate-task_... store. The program must
// answer `delegate` (create the owning task and its child conversation in one commit) and `children` (list the
// conversations owned by this conversation's tasks, with status) before ThroughLine can nest them under the lead.
const required: readonly string[] = ["delegate", "children"];

test("the program protocol carries delegate and children for child conversations in the parent's store", () => {
	const missing = required.filter((name) => !METHODS.includes(name as Method));
	assert.deepEqual(missing, [], `methods missing from the Durable agent protocol: ${missing.join(", ")}`);
});
