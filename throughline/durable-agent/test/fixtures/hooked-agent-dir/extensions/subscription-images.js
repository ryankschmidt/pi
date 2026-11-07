// An extension that registers a tool and also hooks an event; the Durable loader must refuse it whole.
export default function hooked(pi) {
	pi.registerTool({ name: "inspect_image", description: "x", parameters: { type: "object" }, execute: async () => ({ content: [] }) });
	pi.on("before_agent_start", () => undefined);
}
