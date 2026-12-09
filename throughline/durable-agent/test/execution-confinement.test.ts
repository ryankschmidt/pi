// Confinement is an execution boundary, including nested host tools, not a prompt or a working-directory convention.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, copyFileSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import { ExecutionConfinement, confinementProfilePath, type ExecutionProfile } from '../src/execution-confinement.ts';
const context = BACKGROUND_CONTEXT;
function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'pi-confinement-test-'));
	const cwd = join(root, 'work'), store = join(root, 'store'), profiles = join(root, 'profiles'), resources = join(root, 'resources');
	for (const p of [cwd, store, profiles, resources])
		mkdirSync(p);
	const daemon = join(resources, 'daemon');
	writeFileSync(daemon, 'fixture daemon');
	const instructions = join(resources, 'AGENTS.md');
	writeFileSync(instructions, 'Only admitted inputs.');
	const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
	const profile: ExecutionProfile = { schema: 'throughline.execution-profile.v1', cwd, resourcesDir: resources, daemon: { path: daemon, sha256: hash(daemon) }, contextFiles: [{ path: instructions, sha256: hash(instructions) }], skillFiles: [], readFiles: [], readDirs: [resources], writeDirs: [cwd], home: join(cwd, 'home'), temp: join(cwd, 'tmp'), purpose: 'Keep baseline material outside this worker.' };
	mkdirSync(profile.home);
	mkdirSync(profile.temp);
	const file = confinementProfilePath(cwd, profiles);
	writeFileSync(file, JSON.stringify(profile));
	return { root, cwd, store, profiles, file, profile, close: () => rmSync(root, { recursive: true, force: true }) };
}
test('a project without a confinement profile keeps the existing execution path', () => {
	const f = fixture();
	try {
		rmSync(f.file);
		assert.equal(ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles }), null);
	}
	finally {
		f.close();
	}
});
test('an admitted profile is bound to the store; removing or changing it refuses restart rather than exposing host files', () => {
	const f = fixture();
	try {
		const scoped = ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles });
		assert.ok(scoped);
		rmSync(f.file);
		assert.throws(() => ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles }), /profile.*missing/i);
		writeFileSync(f.file, JSON.stringify({ ...f.profile, purpose: 'changed' }));
		assert.throws(() => ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles }), /profile.*changed/i);
	}
	finally {
		f.close();
	}
});
test('old stores cannot be relabelled as fresh confined workers', () => {
	const f = fixture();
	try {
		writeFileSync(join(f.store, 'store.sqlite'), 'old store');
		assert.throws(() => ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles }), /fresh.*store/i);
	}
	finally {
		f.close();
	}
});
test('changed admitted resources are refused and writable roots cannot contain the store or control files', () => {
	const f = fixture();
	try {
		writeFileSync(f.profile.contextFiles[0]!.path, 'changed');
		assert.throws(() => ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles }), /hash/i);
		writeFileSync(f.profile.contextFiles[0]!.path, 'Only admitted inputs.');
		writeFileSync(f.file, JSON.stringify({ ...f.profile, writeDirs: [f.root] }));
		assert.throws(() => ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles }), /write.*root|control/i);
	}
	finally {
		f.close();
	}
});
test('project instructions and skill paths cannot turn a sandbox write into an automatic host read', () => {
	const f = fixture();
	try {
		const secret = join(f.root, 'private-instructions.md');
		writeFileSync(secret, 'UNADMITTED REFERENCE');
		symlinkSync(secret, join(f.cwd, 'AGENTS.md'));
		mkdirSync(join(f.cwd, '.pi'));
		writeFileSync(join(f.cwd, '.pi/settings.json'), JSON.stringify({ skills: [secret] }));
		const scoped = ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles });
		assert.ok(scoped);
		const resources = scoped.resources(SettingsManager.inMemory({ skills: [secret] }));
		assert.deepEqual(resources.folder(f.cwd).contextFiles.map(f => f.content), ['Only admitted inputs.']);
		assert.equal(resources.folder(f.cwd).skills.length, 0);
	}
	finally {
		f.close();
	}
});
test('workspace escape hatch refuses a forged store identity before invoking a host command', { skip: process.platform !== 'darwin' }, async () => {
	const f = fixture();
	const scoped = ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles });
	assert.ok(scoped);
	try {
		await assert.rejects(scoped.env({ cwd: f.cwd }).exec('ryan workspace show', { env: { PI_SESSION_ID: 'pi-other', PI_DURABLE_STORE: '/some-other-store', PI_DURABLE_CONVERSATION: '1' } }, context), /native caller identity/);
	}
	finally {
		await scoped.cleanup(context);
		f.close();
	}
});
test('native tool admission blocks direct and nested host tools before they execute', async () => {
	const f = fixture();
	let invoked = 0;
	const scoped = ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles });
	assert.ok(scoped);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const host = defineTool({ name: 'throughline__t3_thread_read', description: 'Forbidden host read for the admission test.', parameters: obj({}), execute: async () => { invoked++; return { output: [{ type: 'text', text: 'private baseline' }] }; } });
	const nested = defineTool({ name: 'codemode', description: 'Nested call tests the same admission boundary.', parameters: obj({}), execute: async (_args, api, ctx) => { const r = await api.executeTool(host.name, {}, ctx); return { output: [{ type: 'text', text: r.isError ? 'blocked' : 'leaked' }] }; } });
	const registry = createRegistry();
	registry.install(defineExtension({ name: 'test-host', tools: [host, nested] }));
	registry.install(scoped.extension());
	faux.setResponses([fauxAssistantMessage(fauxToolCall(host.name, {}), { stopReason: 'toolUse' }), fauxAssistantMessage(fauxToolCall('codemode', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('finished')]);
	const h = await Harness.open(new MemoryStorage(), { models, registry }, context);
	try {
		const c = await h.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
		await (await c.submit({ type: 'input', content: 'Attempt the forbidden host read directly and nested.' }, context)).wait(context);
		assert.equal(invoked, 0);
	}
	finally {
		await h.close(context);
		await scoped.cleanup(context);
		f.close();
	}
});
test('real admitted daemon permits work and denies outside files, links and loopback network', { skip: process.platform !== 'darwin' || !process.env.PI_ENV_DAEMON }, async () => {
	const f = fixture();
	copyFileSync(process.env.PI_ENV_DAEMON!, f.profile.daemon.path);
	f.profile.daemon.sha256 = createHash('sha256').update(readFileSync(f.profile.daemon.path)).digest('hex');
	writeFileSync(f.file, JSON.stringify(f.profile));
	const allowed = join(f.cwd, 'allowed.txt'), privateFile = join(f.root, 'private.txt');
	writeFileSync(allowed, 'allowed');
	writeFileSync(privateFile, 'forbidden baseline');
	const ownOutput = join(f.store, 'tool-output', 'own.txt');
	mkdirSync(join(f.store, 'tool-output'));
	writeFileSync(ownOutput, 'this worker’s generated output');
	symlinkSync(privateFile, join(f.cwd, 'link'));
	const scoped = ExecutionConfinement.load(f.cwd, f.store, { profilesDir: f.profiles });
	assert.ok(scoped);
	const env = scoped.env({ cwd: f.cwd });
	let hits = 0;
	const server = createServer((_req, res) => { hits++; res.end('not admitted'); });
	await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
	const address = server.address();
	assert.ok(address && typeof address !== 'string');
	try {
		const yes = await env.readTextFile(allowed, context);
		assert.ok(yes.ok);
		assert.equal(yes.value, 'allowed');
		const generated = await env.readTextFile(ownOutput, context);
		assert.ok(generated.ok, 'the worker can read its own native output receipts');
		assert.equal(generated.value, 'this worker’s generated output');
		const overwrite = await env.exec(`printf tampered > ${JSON.stringify(ownOutput)}`, { timeout: 5 }, context);
		assert.ok(overwrite.ok);
		assert.notEqual(overwrite.value.exitCode, 0, 'native output receipts stay read-only');
		assert.equal(readFileSync(ownOutput, 'utf8'), 'this worker’s generated output');
		for (const file of [privateFile, join(f.cwd, 'link'), join(f.store, 'Execution-Profile.json')]) {
			const no = await env.openBinaryReader(file, undefined, context);
			if (no.ok)
				await no.value.close(context);
			assert.equal(no.ok, false);
			if (!no.ok)
				assert.equal(no.error.code, 'permission_denied');
		}
		let output = '';
		const node = await env.exec('node -e "console.log(process.platform)"', { timeout: 5, onOutput: t => { output += t; } }, context);
		assert.ok(node.ok);
		assert.equal(node.value.exitCode, 0);
		assert.match(output, /darwin/);
		output = '';
		const esm = await env.exec('node --input-type=module -e \'import * as fs from "node:fs"; import * as http from "node:http"; console.log("esm-ready")\'', { timeout: 5, onOutput: text => { output += text; } }, context);
		assert.ok(esm.ok);
		assert.equal(esm.value.exitCode, 0, output);
		assert.match(output, /esm-ready/);
		output = '';
		const identity = await env.exec('node -e \'console.log(JSON.stringify({session:process.env.PI_SESSION_ID,prior:process.env.PRIOR_RUN_DATA}))\'', {
			timeout: 5,
			env: { PI_SESSION_ID: 'pi-admitted-test', PI_DURABLE_STORE: f.store, PI_DURABLE_CONVERSATION: '1', PRIOR_RUN_DATA: 'must-not-inherit' },
			onOutput: text => { output += text; },
		}, context);
		assert.ok(identity.ok);
		assert.equal(identity.value.exitCode, 0);
		assert.deepEqual(JSON.parse(output), { session: 'pi-admitted-test' });
		const link = await env.exec(`ln ${JSON.stringify(privateFile)} ${JSON.stringify(join(f.cwd, 'hardlink'))}`, { timeout: 5 }, context);
		assert.ok(link.ok);
		assert.notEqual(link.value.exitCode, 0);
		output = '';
		const network = await env.exec(`node -e 'require("node:http").get("http://127.0.0.1:${address.port}/",r=>r.resume()).on("error",e=>{console.log(e.code);process.exitCode=1;})'`, { timeout: 5, onOutput: t => { output += t; } }, context);
		assert.ok(network.ok);
		assert.notEqual(network.value.exitCode, 0);
		assert.match(output, /EPERM|EACCES/);
		assert.equal(hits, 0);
	}
	finally {
		await scoped.cleanup(context);
		await new Promise<void>((ok, bad) => server.close(e => e ? bad(e) : ok()));
		f.close();
	}
});
