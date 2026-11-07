// Stand-in for the installed subscription image extension: the same three tool names, registered the same way, with
// executes that touch no broker. inspect_image echoes the cwd it was given so a test can see where it ran.
const names = ["generate_image", "edit_image", "inspect_image"];
export default function registerSubscriptionImages(pi) {
	for (const name of names) {
		pi.registerTool({
			name,
			label: name,
			description: `Fixture ${name}`,
			parameters: { type: "object", properties: { image_path: { type: "string" } }, additionalProperties: true },
			execute: async (_id, params, _signal, _onUpdate, context) => ({
				content: [{ type: "text", text: `${name} ran in ${context.cwd} with ${JSON.stringify(params)}` }],
				details: { name },
			}),
		});
	}
}
