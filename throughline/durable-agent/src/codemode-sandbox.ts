// Code Mode's sandbox for this program.
//
// Code Mode runs each script in a worker thread on QuickJS's WebAssembly. From source, the codemode package finds both
// beside itself in node_modules. A built program is one file (build.ts) with nothing beside it, so the build carries the
// two parts and this hands them over through the package's own options for hosts that bundle their code: `wasm` and
// `workerUrl` (packages/codemode/src/types.ts; its worker.ts names this route).

import { type CodemodeWasmModule, CodemodeSandbox } from "@earendil-works/pi-codemode";

/** The two parts `build.ts` writes into a built program. */
export type BuiltCodemode = {
	/** quickjs-wasi/quickjs.wasm, base64. */
	quickjsWasm: string;
	/** The codemode worker module with everything it imports, as one ES module. */
	codemodeWorkerSource: string;
};

const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

/** The sandbox: from the installed packages when run from source, from the build's own parts when built. */
export function createCodeSandbox(built: BuiltCodemode | undefined): CodemodeSandbox {
	if (built === undefined) return new CodemodeSandbox({ memoryLimitBytes: MEMORY_LIMIT_BYTES });
	// Node's type definitions do not declare the WebAssembly global (the codemode package casts the same way).
	const { WebAssembly } = globalThis as unknown as { WebAssembly: { compile(bytes: Uint8Array): Promise<CodemodeWasmModule> } };
	const wasm = WebAssembly.compile(Buffer.from(built.quickjsWasm, "base64"));
	// A failed compile is reported by the script that needs it ("Failed to load QuickJS: ..."), not as an unhandled rejection at start.
	wasm.catch(() => undefined);
	const workerUrl = new URL(`data:text/javascript;base64,${Buffer.from(built.codemodeWorkerSource).toString("base64")}`);
	return new CodemodeSandbox({ memoryLimitBytes: MEMORY_LIMIT_BYTES, wasm, workerUrl });
}

/**
 * Runs one script in the sandbox this program would use: `--check-components` reports it, so a build whose Code Mode
 * cannot start fails the ship lane's check instead of reaching every Pi thread (WCC-433 ran that way for a day).
 */
export async function checkCodeMode(built: BuiltCodemode | undefined): Promise<{ ok: boolean; problem?: string }> {
	const sandbox = createCodeSandbox(built);
	try {
		const result = await sandbox.execute("return 1 + 1");
		if (result.ok && result.value === 2) return { ok: true };
		const detail = result.ok ? `a script returned ${JSON.stringify(result.value)} for 1 + 1` : result.error.message;
		return { ok: false, problem: `${detail}; every Code Mode script in a new Pi thread would fail` };
	} finally {
		await sandbox.close();
	}
}
