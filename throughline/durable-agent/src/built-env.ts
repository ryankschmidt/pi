// Imported first by main.ts. A built program has no coding-agent package folder on disk, and the coding agent reads its
// package.json as it loads and names its README, docs and examples from that folder (config.ts, getPackageDir). Its
// documented override, PI_PACKAGE_DIR, points it at the copies of those files Ship Warden ships beside the program.
//
// The value is the program's own, for its bundled coding agent, which reads it on every getPackageDir call, so it stays
// set for the program's life. It is not handed on (Dec 6, 2026): a stock Pi started from an agent's command, or by Live
// Ledger's reader at every compaction, read it and took the shipped 1.8.0 package for its own (`pi --version` answered
// 1.8.0, `ryan install` refused from an agent seat). `forChildren` gives a process the value the program was started
// with, or none. It is used where the program starts a process for the agent's work, which can run any program, Pi
// included: the bash tool's commands (setup.ts) and Live Ledger's reader (live-ledger.ts). Two processes are left on the
// program's own environment, because they run this program's own code and start no Pi: the watcher (reaper.ts, whose
// source is also bundled and run on its own, so it does not import this file) and the image module's schema check
// (component-check.ts).

import { BUILD, packageFilesDir } from "./shipped.ts";

/** What this file sets on the program's environment for the program's own libraries; nothing from source. */
const OWN: Readonly<Record<string, string>> = BUILD === undefined ? {} : { PI_PACKAGE_DIR: packageFilesDir("pi", () => "") };
/** The value the program was started with for each name in OWN; undefined when it was started without it. */
const STARTED_WITH: Readonly<Record<string, string | undefined>> = Object.fromEntries(Object.keys(OWN).map((name) => [name, process.env[name]]));
Object.assign(process.env, OWN);

/**
 * The environment for a process the program starts for the agent's work: a copy of `env` in which every name this file
 * set for the program's own libraries has the value the program was started with, or is absent when it had none.
 */
export function forChildren(
	env: NodeJS.ProcessEnv = process.env,
	own: Readonly<Record<string, string>> = OWN,
	startedWith: Readonly<Record<string, string | undefined>> = STARTED_WITH,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) if (value !== undefined && !(name in own)) out[name] = value;
	for (const name of Object.keys(own)) {
		const value = startedWith[name];
		if (value !== undefined) out[name] = value;
	}
	return out;
}
