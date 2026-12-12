// The agent program's HTTP setup against a server on this machine, which is where the provider broker's tunnel listens.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { configureHttp } from "../src/http.ts";

// On Dec 12, 2026 model requests in Ryan's threads failed with "fetch failed: other side closed (UND_ERR_SOCKET)": the
// provider broker had closed a connection idle for 5 seconds, the agent process had been busy and had not seen it, and
// its next request went out on the closed connection. Measured that day against the broker with this undici, the
// process kept busy between requests: 3 of 9 requests failed that way on kept connections, 0 of 9 with one connection
// per request. A kept connection is what can be stale, so none is kept.
test("a request to a server on this machine opens its own connection, so none goes out on one the server already closed", { timeout: 60_000 }, async () => {
	let connections = 0;
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => res.end("ok"));
	});
	server.on("connection", () => {
		connections += 1;
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		configureHttp({ getGlobalSettings: () => ({}), getHttpIdleTimeoutMs: () => 300_000 } as unknown as SettingsManager);
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
		for (let request = 1; request <= 3; request++) assert.equal(await (await fetch(url, { method: "POST", body: "{}" })).text(), "ok", `request ${request}`);
		assert.equal(connections, 3, "three requests, three connections");
	} finally {
		server.close();
		server.closeAllConnections();
	}
});
