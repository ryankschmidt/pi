// The agent's control socket: a second client of the same store. In ThroughLine one server speaks for every thread of a
// store on the program's stdin, so a thread forked into the store is served by the same link. In the new T3 Code each
// thread is its own process (the RPC program, rpc.ts), and only one program may own a store (lock.ts). So the program
// that owns the store also listens here, and the process of a thread forked into the store, which finds the store
// owned, speaks the same protocol (protocol.ts) on this socket instead of starting a second program.
//
// Same user only: the socket sits in a new private folder (0700, made before the socket exists) under the per-user
// temporary folder, as the read socket does (owner-read.ts), and its path is written in the store's owner.lock.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type OwnerControl = { readonly socket: string; close(): Promise<void> };

/** Listen, and hand each connection to `onClient`. Throws if the socket cannot be created; the program then runs without it. */
export async function serveOwnerControl(onClient: (socket: Socket) => void, connections = 16): Promise<OwnerControl> {
	const folder = mkdtempSync(join(tmpdir(), "pi-durable-"));
	const socketPath = join(folder, "control.sock");
	const open = new Set<Socket>();
	const server = createServer((socket) => {
		open.add(socket);
		socket.on("close", () => open.delete(socket));
		socket.on("error", () => socket.destroy());
		onClient(socket);
	});
	server.maxConnections = connections;
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => resolve());
		});
	} catch (error) {
		rmSync(folder, { recursive: true, force: true });
		throw error;
	}
	return {
		socket: socketPath,
		close: async () => {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				for (const socket of open) socket.destroy();
			});
			rmSync(folder, { recursive: true, force: true });
		},
	};
}
