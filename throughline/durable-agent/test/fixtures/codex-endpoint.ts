// A test-only local endpoint that speaks the Codex Responses SSE protocol, so the program tests can run a Codex model
// through pi-ai's own openai-codex-responses provider with exact control of every stream. Event shapes follow
// upstream's hand-written Codex stream tests (packages/ai/test/openai-codex-stream.test.ts). Like the provider broker,
// it has no 'upgrade' listener and refuses every non-POST with a 403 permission error, so pi-ai's websocket attempt
// fails and the request goes over SSE, as it does on the Mac.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { zstdDecompressSync } from "node:zlib";

export type CodexEvent = Record<string, unknown>;
/** One scripted answer: its events in order; `hold` keeps the stream open after them, as a cut-off answer. */
export type ScriptedResponse = { events: CodexEvent[]; hold?: boolean };
export type CodexRequest = Record<string, unknown> & { input?: unknown[]; tools?: unknown[] };

export type CodexEndpoint = {
	/** The provider baseUrl for models.json: pi-ai keeps a baseUrl that already ends in /codex/responses. */
	readonly baseUrl: string;
	/** Bodies of the POSTs to /codex/responses, decoded, in arrival order. */
	readonly posts: CodexRequest[];
	/** Method and path of every refused request (the websocket attempts). */
	readonly refused: { method: string; url: string }[];
	close(): Promise<void>;
};

/** Start the endpoint on a free loopback port; the nth POST is answered by `script[n]`. */
export async function startCodexEndpoint(script: readonly ScriptedResponse[]): Promise<CodexEndpoint> {
	const posts: CodexRequest[] = [];
	const refused: { method: string; url: string }[] = [];
	const open = new Set<ServerResponse>();
	const server = createServer((request, response) => {
		if (request.method !== "POST" || request.url !== "/codex/responses") {
			refused.push({ method: request.method ?? "", url: request.url ?? "" });
			request.resume();
			response.writeHead(403, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					type: "error",
					error: { type: "permission_error", message: "request refused by provider broker policy" },
				}),
			);
			return;
		}
		void readBody(request).then((body) => {
			const index = posts.length;
			posts.push(body);
			const scripted = script[index];
			if (scripted === undefined) {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: `codex endpoint fixture has no answer for request ${index + 1}` } }));
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			for (const event of scripted.events) response.write(`data: ${JSON.stringify(event)}\n\n`);
			if (scripted.hold === true) {
				open.add(response);
				response.on("close", () => open.delete(response));
			} else {
				response.end();
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/codex/responses`,
		posts,
		refused,
		close: () =>
			new Promise<void>((resolve) => {
				for (const response of open) response.destroy();
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

// pi-ai compresses SSE request bodies with zstd when the runtime has it.
async function readBody(request: IncomingMessage): Promise<CodexRequest> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	const raw = Buffer.concat(chunks);
	const text = request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw).toString("utf8") : raw.toString("utf8");
	return JSON.parse(text) as CodexRequest;
}

/** A completed reasoning item with encrypted content, as Codex returns it for store:false requests. */
export function reasoningItem(outputIndex: number, id: string, encrypted: string): CodexEvent[] {
	return [
		{ type: "response.output_item.added", output_index: outputIndex, item: { type: "reasoning", id, summary: [] } },
		{
			type: "response.output_item.done",
			output_index: outputIndex,
			item: {
				type: "reasoning",
				id,
				summary: [{ type: "summary_text", text: "Planning the tool call." }],
				encrypted_content: encrypted,
			},
		},
	];
}

/** One function_call item; pi-ai keys the tool call `<callId>|<itemId>`. */
export function functionCallItem(
	outputIndex: number,
	callId: string,
	itemId: string,
	name: string,
	args: Record<string, unknown>,
): CodexEvent[] {
	const json = JSON.stringify(args);
	return [
		{
			type: "response.output_item.added",
			output_index: outputIndex,
			item: { type: "function_call", id: itemId, call_id: callId, name, arguments: "" },
		},
		{ type: "response.function_call_arguments.delta", output_index: outputIndex, delta: json },
		{
			type: "response.output_item.done",
			output_index: outputIndex,
			item: { type: "function_call", id: itemId, call_id: callId, name, arguments: json, status: "completed" },
		},
	];
}

/** The start of an assistant message and its text deltas, without the closing item. */
export function messageStart(outputIndex: number, id: string, deltas: readonly string[]): CodexEvent[] {
	return [
		{
			type: "response.output_item.added",
			output_index: outputIndex,
			item: { type: "message", id, role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", output_index: outputIndex, part: { type: "output_text", text: "" } },
		...deltas.map((delta) => ({ type: "response.output_text.delta", output_index: outputIndex, delta })),
	];
}

/** A whole assistant message: its start, deltas and closing item. */
export function messageItem(outputIndex: number, id: string, deltas: readonly string[]): CodexEvent[] {
	return [
		...messageStart(outputIndex, id, deltas),
		{
			type: "response.output_item.done",
			output_index: outputIndex,
			item: {
				type: "message",
				id,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: deltas.join("") }],
			},
		},
	];
}

/** A whole response: created, the given items, completed. */
export function codexResponse(id: string, items: readonly CodexEvent[]): CodexEvent[] {
	return [{ type: "response.created", response: { id } }, ...items, completed(id)];
}

function completed(id: string): CodexEvent {
	return {
		type: "response.completed",
		response: {
			id,
			status: "completed",
			usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } },
		},
	};
}
