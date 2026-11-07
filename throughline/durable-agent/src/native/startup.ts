import { pathToFileURL } from "node:url";
import { boundaryGate } from "./boundary.ts";
import { imageTools } from "./image-tools.ts";
import { leadBoundary } from "./lead-boundary.ts";
import { showMePrompt } from "./show-me.ts";

type Options = {
	cwd: string;
	agentId: string;
	transcript: string;
	windowSize(provider: string, model: string): number | undefined;
	boundaryPath?: string;
	promptPath?: string;
	imagePath?: string;
};

async function capability(path: string) {
	try { return await import(pathToFileURL(path).href); }
	catch (error) {
		throw new Error(`NATIVE_CAPABILITY_UNAVAILABLE: ${path}; Pi agents cannot start without this shared capability. Install the shared capability through its owning delivery path before switching runtimes. ${error instanceof Error ? error.message : String(error)}`);
	}
}

export async function nativeExtensions(options: Options) {
	const boundary = await capability(options.boundaryPath ?? "/Users/Admin/core-root/src/tools/boundary-gate/dist/shared.mjs");
	const prompt = await capability(options.promptPath ?? "/Users/Admin/core-root/src/tools/show-me/show-me-core.js");
	const images = await capability(options.imagePath ?? "/Users/Admin/core-root/src/tools/subscription-images/shared.mjs");
	return {
		extensions: [leadBoundary(boundary, options), boundaryGate(boundary, options), showMePrompt(prompt), imageTools(images, options.cwd)],
		readOnly: new Set(["inspect_image"]),
	};
}
