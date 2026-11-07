import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";

export function showMePrompt(shared: { expandShowMePrompt(text: string): string }) {
	const expand = (message: Message): Message => {
		if (message.role !== "user") return message;
		const first = typeof message.content === "string" ? message.content : message.content[0]?.type === "text" ? message.content[0].text : undefined;
		if (first === undefined) return message;
		const text = shared.expandShowMePrompt(first);
		if (text === first) return message;
		if (typeof message.content === "string") return { ...message, content: text };
		return { ...message, content: [{ type: "text", text }, ...message.content.slice(1)] };
	};
	return defineExtension({ name: "show-me-prompts", hooks: [hook(GenerationTask, {
		beforeRequest: (request: { readonly messages: readonly Message[] }) => {
			const messages = request.messages.map(expand);
			return messages.some((message, index) => message !== request.messages[index]) ? { messages } : undefined;
		},
	})] });
}
