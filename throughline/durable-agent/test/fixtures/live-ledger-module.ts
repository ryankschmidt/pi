// Where the tests find a built copy of Live Ledger's logic module (dist/, commands/, package.json): the copy pinned in an
// installed program, else Ship Warden's shipped one, else its Tier 1 folder on this Mac built to dist/. LIVE_LEDGER_MODULE
// names another. A copy counts when it holds every file the features manifest says the program loads, so a shipped copy
// older than the add-on (one that lacks a file the add-on now imports) is passed over for the Tier 1 build, and the
// tests run on the module the add-on was written for. `ryan ship check durable` is what refuses a program whose shipped
// module is behind it. The tests fail, saying how to build it, when none is found: a skipped test would hide the add-on.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LIVE_LEDGER_FEATURE, SHIPPED_LIVE_LEDGER } from "../../src/shipped.ts";

export function builtLiveLedgerModule(): string {
	const whole = (dir: string): boolean => LIVE_LEDGER_FEATURE.contract.module_files.every((file) => existsSync(join(dir, "dist", file))) && existsSync(join(dir, "commands"));
	const found = [
		process.env.LIVE_LEDGER_MODULE,
		fileURLToPath(new URL("../../capabilities/live-ledger/", import.meta.url)),
		SHIPPED_LIVE_LEDGER,
		join(homedir(), "core-root/vault/01_Projects/workbench/tools/live-ledger"),
	].find((dir): dir is string => dir !== undefined && whole(dir));
	assert.ok(found, "no built Live Ledger logic module with every file the features manifest names was found: build it (pnpm run build in its Tier 1 folder, workbench/tools/live-ledger) or set LIVE_LEDGER_MODULE");
	return found;
}
