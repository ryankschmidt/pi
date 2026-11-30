// A real process that dies by SIGKILL at a named point of a fold, a compaction or a rewind, on a persisted store. The kill
// tests in test/live-ledger.test.ts start it on a store folder, see it die, and open the same store again.
//   node live-ledger-kill-program.ts <world folder> <scenario> <kill point>
// Scenarios and kill points:
//   fold    broker-answer    the broker has answered a request and the process dies before the answer is stored
//           before-ledger    the fold's requests are answered and stored; dies before the commit that writes the ledger
//           after-ledger     dies when that commit is durable, before the file beside the store is written
//   compaction     before-placement the account is stored with the compaction task; dies before the commit that places the compaction
//                  during-reader    the handoff reader (the world's stand-in) has been started and has not answered; nothing is stored yet
//   rewind  before-fork      dies before the commit that creates the fork
//           after-fork       dies when that commit is durable, before any answer could leave
// The kill is the process killing itself at a storage commit (or inside the broker's answer), so the point is exact.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Storage, StorageWrite } from "@earendil-works/pi-durable";
import { fakeJev, OPERATOR, userEntry, world } from "./live-ledger-world.ts";

const [root, scenario, point] = process.argv.slice(2) as [string, string, string];
const die = (): never => {
	process.kill(process.pid, "SIGKILL");
	// SIGKILL is not delivered synchronously on every platform; nothing may run past this point.
	for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
};

/** `storage` with a kill before or after the first commit that holds a write `match` accepts. */
function killAt(when: "before" | "after", match: (write: StorageWrite) => boolean): (storage: Storage) => Storage {
	return (storage) =>
		new Proxy(storage, {
			get(target, property) {
				if (property === "commit") {
					const commit: Storage["commit"] = async (batches, receive, context) => {
						const hit = batches.some((batch) => batch.some(match));
						if (hit && when === "before") die();
						const result = await target.commit(batches, receive, context);
						if (hit && when === "after") die();
						return result;
					};
					return commit;
				}
				const value = Reflect.get(target, property) as unknown;
				return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
			},
		});
}
const createsLedger = (write: StorageWrite) => write.type === "document.create" && write.record.kind === "liveledger.ledger.rewindable";
const placesCompaction = (write: StorageWrite) => write.type === "entry" && write.value.kind === "pi.compaction";
const createsFork = (write: StorageWrite) => write.type === "conversation" && write.value.parent !== undefined;

const jev = fakeJev();
const storage =
	point === "before-ledger"
		? killAt("before", createsLedger)
		: point === "after-ledger"
			? killAt("after", createsLedger)
			: point === "before-placement"
				? killAt("before", placesCompaction)
				: point === "before-fork"
					? killAt("before", createsFork)
					: point === "after-fork"
						? killAt("after", createsFork)
						: undefined;
const w = await world({ root, jev, settings: { keepRecentTokens: 400 }, ...(storage === undefined ? {} : { storage }) });

if (scenario === "fold") {
	// The broker's answer to the first request is ready and the process dies before a byte of it is stored.
	if (point === "broker-answer") jev.answered = () => die();
	await w.say("Read the store file and tell me what it holds.", w.root, OPERATOR);
} else if (scenario === "compaction") {
	await w.say("First, list the files in the store folder.", w.root, OPERATOR);
	// JEV does not answer for the second run: it stays pending, and its message must cross the compaction whole.
	jev.refusing = true;
	await w.say("Then tell me which is the largest.\nNever delete one.", w.root, OPERATOR);
	jev.refusing = false;
	if (point === "during-reader") {
		// The stand-in reader records that it was started, then waits; the program dies while the compaction waits for it.
		w.readerControl({ mode: "slow", ms: 4000 });
		setInterval(() => {
			if (existsSync(join(root, "reader-calls.jsonl"))) die();
		}, 5);
	}
	await w.compact("check the tests before anything else");
} else if (scenario === "rewind") {
	await w.say("alpha: list the files.", w.root, OPERATOR);
	await w.say("beta: name the largest.", w.root, OPERATOR);
	await w.say("gamma: name the smallest.", w.root, OPERATOR);
	await w.rewind(w.root, userEntry(await w.entries(), "gamma: name the smallest."));
}
// Reached only when the kill point was never hit: the test then fails on the exit code.
console.log("the scenario ended without the kill");
process.exit(7);
