// JEV read guard Pi extension: after the stock `read` tool runs on a large file without offset/limit, the model gets the
// file's outline plus the passages JEV picks for the agent's stated reason, never the whole file. Guard logic lives in
// throughline/durable-agent/src/read-guard.ts; the stock-Pi adapter is read-guard-pi.ts; this file only mounts it.
// Load with: pi --extension throughline/extensions/jev-read-guard/jev-read-guard.ts

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { brokerJev } from "../../durable-agent/src/read-guard.ts";
import { installPiReadGuard, type PiReadHost } from "./read-guard-pi.ts";

/** Mounts the guard; records go to ~/.local/state/throughline/read-guard.jsonl and the session, JEV outages warn in the UI. */
export default function (pi: ExtensionAPI): void {
	// ExtensionAPI's `on` is a long overload set; the guard uses three of its events with these exact shapes.
	installPiReadGuard(pi as unknown as PiReadHost, { jev: brokerJev() });
}
