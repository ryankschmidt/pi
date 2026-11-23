// Where this program finds the components Ship Warden ships beside it, and what a built program knows about itself.
//
// Since Nov 23, 2026 the program is built into one file and shipped by Ship Warden to one folder, with no copy made per
// install, so it loads each component from the one folder Ship Warden ships it to: the image tools from
// subscription-images, Live Ledger's logic module, the show-me skill, and every component that offers Pi tools. A ship of
// one of them reaches the next program that starts; a running program keeps what it loaded. The checks the old installer
// ran on its copies run in `ryan ship check durable` and `ryan ship status durable`, through `--check-components`.

import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Values `build.ts` writes into a built program; undefined when the program runs from its source. */
declare const PI_DURABLE_BUILD: { commit: string; durableVersion: string; reaperSource: string; photonWasm: string } | undefined;

/** What a built program was built from; undefined when the program runs from its source. */
export const BUILD = typeof PI_DURABLE_BUILD === "undefined" ? undefined : PI_DURABLE_BUILD;

/** Ship Warden's Tier 2 tools folder: one folder per shipped component. */
export const SHIPPED_TOOLS = join(homedir(), "core-root/src/tools");
/** The shipped subscription-images module the image tools load. */
export const SHIPPED_IMAGE_MODULE = join(SHIPPED_TOOLS, "subscription-images");
/** The shipped Live Ledger logic module (dist/, commands/, package.json). */
export const SHIPPED_LIVE_LEDGER = join(SHIPPED_TOOLS, "live-ledger");
/** The shipped show-me folder: its skill file, its tool (dist/cli.js) and its visual standard (references/). */
export const SHIPPED_SHOW_ME = join(SHIPPED_TOOLS, "show-me");
/** The shipped show-me skill file. */
export const SHIPPED_SHOW_ME_SKILL = join(SHIPPED_SHOW_ME, "show-me.md");

/**
 * The folder holding the package files of `name` ("pi" or "pi-durable"): beside a built program (Ship Warden ships them
 * there), or the package folder itself when the program runs from source.
 */
export function packageFilesDir(name: "pi" | "pi-durable", sourceDir: () => string): string {
	return BUILD === undefined ? sourceDir() : fileURLToPath(new URL(`./${name}/`, import.meta.url));
}
