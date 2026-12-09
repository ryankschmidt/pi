// Stands in for stock Pi when the RPC program asks it for the model list (rpc.ts, modelList): no models.
process.stdin.setEncoding("utf8");
process.stdin.on("data", () => {
	process.stdout.write(`${JSON.stringify({ type: "response", id: "models", command: "get_available_models", success: true, data: { models: [] } })}\n`);
});
