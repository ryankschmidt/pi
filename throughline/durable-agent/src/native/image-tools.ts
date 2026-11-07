import type { Context, JsonValue } from "@earendil-works/chord";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";

/** The image capability owns validation, broker access, and previews; Durable owns only tool registration. */
export type ImageCapability = {
	imageToolDescriptions: Record<string, string>;
	imageToolParameters: Record<string, object>;
	runImageTool(name: string, args: unknown, cwd: string, signal?: AbortSignal): Promise<{ content: ToolExecutionResult["output"]; details: unknown }>;
};

export function imageTools(capability: ImageCapability, defaultCwd: string) {
	const tools = Object.keys(capability.imageToolDescriptions).map((name) => {
		const execute = async (input: unknown, api: ToolExecutionApi, context: Context) => {
			const response = await capability.runImageTool(name, input, api.env?.cwd ?? defaultCwd, context.abortSignal);
			return { output: response.content, details: JSON.parse(JSON.stringify(response.details)) as JsonValue };
		};
		return defineTool({ name, description: capability.imageToolDescriptions[name], parameters: capability.imageToolParameters[name], execute } as never);
	});
	return defineExtension({ name: "subscription-images", tools });
}
