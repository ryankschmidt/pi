// Where the tests find a built copy of Live Ledger's logic module (dist/, commands/, package.json): the copy pinned in an
// installed program, else Ship Warden's shipped one, else its Tier 1 folder on this Mac built to dist/. LIVE_LEDGER_MODULE
// names another. The tests fail, saying how to build it, when none is found: a skipped test would hide the add-on.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SHIPPED_LIVE_LEDGER } from "../../install/runtime.ts";

export function builtLiveLedgerModule(): string {
	const found = [
		process.env.LIVE_LEDGER_MODULE,
		fileURLToPath(new URL("../../capabilities/live-ledger/", import.meta.url)),
		SHIPPED_LIVE_LEDGER,
		join(homedir(), "core-root/vault/01_Projects/workbench/tools/live-ledger"),
	].find((dir): dir is string => dir !== undefined && existsSync(join(dir, "dist/Fold.js")) && existsSync(join(dir, "commands")));
	assert.ok(found, "no built Live Ledger logic module found: build it (tsc -p tsconfig.build.json in its Tier 1 folder, workbench/tools/live-ledger) or set LIVE_LEDGER_MODULE");
	return found;
}
