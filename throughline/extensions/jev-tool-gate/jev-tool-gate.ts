// JEV tool gate Pi extension: before bash, read, grep, find, ls, write and edit run, JEV answers typed questions about
// the call and code allows it, narrows it, or blocks it with a reason. Gate logic lives in
// throughline/durable-agent/src/tool-gate.ts; this file only mounts it on the stock Pi extension API.
// Load with: pi --extension throughline/extensions/jev-tool-gate/jev-tool-gate.ts

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultGateJev, installPiToolGate, type PiGateHost } from "../../durable-agent/src/tool-gate.ts";

/** Mounts the gate; records go to ~/.local/state/throughline/tool-gate.jsonl, JEV outages warn in the UI. */
export default function (pi: ExtensionAPI): void {
	// ExtensionAPI's `on` is a long overload set; the gate uses three of its events with these exact shapes.
	installPiToolGate(pi as unknown as PiGateHost, { jev: defaultGateJev() });
}
