// Where this program finds the features Ship Warden ships beside it, and what a built program knows about itself.
//
// Ryan, Nov 23, 2026: "a pi's tier 1 workbench needs to track and call upon the independent modules through contracts it
// establishes and a manifest that tracks all native and shared features/modules". The manifest is
// infra/pi-harness/Pi-Features-Manifest.json in Workbench; the build carries a copy beside main.mjs, and the program reads
// that copy once, when it starts. Each `shared` record names its Tier 2 folder and the contract the program loads it
// through: the image tools (subscription-images), Live Ledger's logic module, the show-me skill, and every component that
// offers Pi tools. A ship of one of them reaches the next program that starts; a running program keeps what it loaded.
// `ryan ship check durable` and `ryan ship status durable` check each one through `--check-components`.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Values `build.ts` writes into a built program; undefined when the program runs from its source. */
declare const PI_DURABLE_BUILD: { commit: string; durableVersion: string; reaperSource: string; photonWasm: string; quickjsWasm: string; codemodeWorkerSource: string } | undefined;

/** What a built program was built from; undefined when the program runs from its source. */
export const BUILD = typeof PI_DURABLE_BUILD === "undefined" ? undefined : PI_DURABLE_BUILD;

/** The Workbench manifest, read when the program runs from source and no other file is named. */
export const TIER1_MANIFEST = "/Users/Admin/core-root/vault/01_Projects/workbench/infra/pi-harness/Pi-Features-Manifest.json";
/** The manifest's name beside a built main.mjs. */
export const MANIFEST_FILE = "Pi-Features-Manifest.json";

export type ImageContract = { kind: "image-tools"; files: string[]; checker: string; tools: string[]; read_only_tools: string[] };
export type SkillContract = { kind: "skill"; file: string; tool?: string; env?: string; references?: string; frontmatter: Record<string, unknown> };
export type LedgerContract = { kind: "live-ledger"; parts: string[]; module_files: string[]; function_exports: string[] };
export type ToolsContract = { kind: "pi-tools"; file: string; exports: string[]; optional_exports?: string[] };
export type Contract = ImageContract | SkillContract | LedgerContract | ToolsContract;
/** One `shared` record of the manifest, its folder resolved against this user's home. */
export type SharedFeature = { id: string; folder: string; contract: Contract; required: boolean; version_from: string };

/** The manifest this program reads: beside a built program, else PI_DURABLE_FEATURES, else the Workbench file. */
export const MANIFEST_PATH =
	BUILD !== undefined && process.env.PI_DURABLE_FEATURES === undefined ? fileURLToPath(new URL(`./${MANIFEST_FILE}`, import.meta.url)) : (process.env.PI_DURABLE_FEATURES ?? TIER1_MANIFEST);

/** The `shared` records of a manifest, refused by name when one lacks what the program loads it by. */
export function sharedFeatures(manifest: unknown): SharedFeature[] {
	const records = (manifest as { schema?: unknown; features?: unknown }).features;
	if ((manifest as { schema?: unknown }).schema !== "pi-features-manifest.v1" || !Array.isArray(records)) throw new Error("FEATURES_MANIFEST_INVALID: not a pi-features-manifest.v1 with a features array");
	const kinds = new Set(["image-tools", "skill", "live-ledger", "pi-tools"]);
	return records
		.filter((record: { kind?: unknown }) => record.kind === "shared")
		.map((record: { id?: unknown; tier2_folder?: unknown; contract?: { kind?: unknown }; required?: unknown; version_from?: unknown }) => {
			if (typeof record.id !== "string" || typeof record.tier2_folder !== "string" || !kinds.has(String(record.contract?.kind))) {
				throw new Error(`FEATURES_MANIFEST_INVALID: shared record ${String(record.id)} needs an id, a tier2_folder and a contract of kind ${[...kinds].join(", ")}`);
			}
			const folder = record.tier2_folder.startsWith("~/") ? join(homedir(), record.tier2_folder.slice(2)) : record.tier2_folder;
			return { id: record.id, folder, contract: record.contract as Contract, required: record.required !== false, version_from: typeof record.version_from === "string" ? record.version_from : "package.json" };
		});
}

/** Every shared feature the program loads, from its manifest, read once. */
export const FEATURES: readonly SharedFeature[] = sharedFeatures(JSON.parse(readFileSync(MANIFEST_PATH, "utf8")));

/** The one feature with a contract of `kind`; the program has exactly one image module, one skill and one Live Ledger. */
function only<K extends Contract["kind"]>(kind: K): SharedFeature & { contract: Extract<Contract, { kind: K }> } {
	const found = FEATURES.filter((feature) => feature.contract.kind === kind);
	if (found.length !== 1) throw new Error(`FEATURES_MANIFEST_INVALID: ${MANIFEST_PATH} has ${found.length} shared ${kind} features; the program loads exactly one`);
	return found[0] as SharedFeature & { contract: Extract<Contract, { kind: K }> };
}

export const IMAGE_FEATURE = only("image-tools");
export const SHOW_ME_FEATURE = only("skill");
export const LIVE_LEDGER_FEATURE = only("live-ledger");
/** The components that offer Pi tools, in manifest order. */
export const TOOL_FEATURES: readonly (SharedFeature & { contract: ToolsContract })[] = FEATURES.filter((feature): feature is SharedFeature & { contract: ToolsContract } => feature.contract.kind === "pi-tools");

/** The shipped subscription-images folder the image tools load. */
export const SHIPPED_IMAGE_MODULE = IMAGE_FEATURE.folder;
/** The shipped Live Ledger logic module (its contract's parts). */
export const SHIPPED_LIVE_LEDGER = LIVE_LEDGER_FEATURE.folder;
/** The shipped show-me folder: its skill file, its tool and its visual standard. */
export const SHIPPED_SHOW_ME = SHOW_ME_FEATURE.folder;
/** The shipped show-me skill file. */
export const SHIPPED_SHOW_ME_SKILL = join(SHOW_ME_FEATURE.folder, SHOW_ME_FEATURE.contract.file);

/**
 * The folder holding the package files of `name` ("pi" or "pi-durable"): beside a built program (Ship Warden ships them
 * there), or the package folder itself when the program runs from source.
 */
export function packageFilesDir(name: "pi" | "pi-durable", sourceDir: () => string): string {
	return BUILD === undefined ? sourceDir() : fileURLToPath(new URL(`./${name}/`, import.meta.url));
}
