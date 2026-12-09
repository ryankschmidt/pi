// A controller-admitted worker scope: file/shell tools run in a deny-default OS sandbox; host tools do not inherit that authority.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import { loadSkills } from '@earendil-works/pi-coding-agent';
import { defineExtension, hook, ToolTask, type EnvTarget, type Extension, type ToolHookCall } from '@earendil-works/pi-durable';
import type { ExecutionEnv, ShellExecOptions } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { Connection, RemoteExecutionEnv } from '@earendil-works/pi-env';
import { AgentResources, type FolderResources, type SettingsManager } from './setup.ts';
export type AdmittedFile = {
	path: string;
	sha256: string;
};
export type ExecutionProfile = {
	schema: 'throughline.execution-profile.v1';
	cwd: string;
	resourcesDir: string;
	daemon: AdmittedFile;
	contextFiles: AdmittedFile[];
	skillFiles: AdmittedFile[];
	readFiles: string[];
	readDirs: string[];
	writeDirs: string[];
	home: string;
	temp: string;
	purpose: string;
};
type BoundProfile = {
	profile: string;
	sha256: string;
	cwd: string;
};
const PROFILE_ROOT = join(homedir(), '.local/state/pi-durable/execution-profiles');
const CORE_TOOLS = new Set(['read', 'write', 'edit', 'bash', 'file_query', 'search_history', 'codemode', 'work_create', 'work_update', 'work_view', 'ledger_view', 'ledger_note']);
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const within = (path: string, root: string) => path === root || path.startsWith(root + sep);
function failure(why: string): never { throw Error(`CONFINEMENT_REFUSED: ${why}. This scope keeps reference material and host capabilities out of the worker; it cannot fall back to host execution.`); }
/** The controller's profile for a canonical working folder; it is outside the worker's writable tree. */
export function confinementProfilePath(cwd: string, root = PROFILE_ROOT): string {
	return join(canonical(root), `${digest(realpathSync(cwd))}.json`);
}
/** One admitted scope for one fresh store; an existing binding is fail-closed across restarts. */
export class ExecutionConfinement {
	readonly profile: ExecutionProfile;
	readonly profileHash: string;
	readonly store: string;
	readonly #file: string;
	readonly #resources: FolderResources;
	readonly #outputDir: string;
	#connection?: Connection;
	#remote?: RemoteExecutionEnv;
	readonly #host: NodeExecutionEnv;
	private constructor(profile: ExecutionProfile, hash: string, file: string, store: string) {
		this.profile = profile;
		this.profileHash = hash;
		this.#file = file;
		this.store = store;
		this.#outputDir = join(store, 'tool-output');
		this.#host = new NodeExecutionEnv({ cwd: profile.cwd });
		this.#resources = { contextFiles: profile.contextFiles.map(f => ({ path: f.path, content: readFileSync(f.path, 'utf8') })), skills: loadSkills({ cwd: profile.resourcesDir, agentDir: profile.resourcesDir, skillPaths: profile.skillFiles.map(f => f.path), includeDefaults: false }).skills };
	}
	/** Load only a controller-created profile, verify its admitted resources and bind it before any model turn. */
	static load(cwd: string, storeDir: string, options: {
		profilesDir?: string;
	} = {}): ExecutionConfinement | null {
		cwd = realpathSync(cwd);
		const store = canonical(storeDir);
		const binding = join(store, 'Execution-Profile.json');
		const file = confinementProfilePath(cwd, options.profilesDir);
		if (!existsSync(file)) {
			if (existsSync(binding))
				failure('the bound execution profile is missing');
			return null;
		}
		const bytes = readFileSync(file);
		const hash = digest(bytes);
		if (existsSync(binding)) {
			const prior = readBinding(JSON.parse(readFileSync(binding, 'utf8')));
			if (prior.profile !== file || prior.sha256 !== hash || prior.cwd !== cwd)
				failure('the bound execution profile changed; use a new admitted worker store');
		}
		else if (existsSync(join(store, 'store.sqlite')))
			failure('confinement requires a fresh dedicated store, not an existing conversation');
		const profile = parseProfile(JSON.parse(bytes.toString('utf8')));
		if (realpathSync(profile.cwd) !== cwd)
			failure('profile working folder does not match the worker');
		for (const f of [profile.daemon, ...profile.contextFiles, ...profile.skillFiles]) {
			if (digest(readFileSync(f.path)) !== f.sha256)
				failure(`admitted file hash changed: ${f.path}`);
		}
		const protectedPaths = [store, canonical(options.profilesDir ?? PROFILE_ROOT), file, profile.resourcesDir, profile.daemon.path, ...profile.contextFiles.map(f => f.path), ...profile.skillFiles.map(f => f.path)];
		for (const root of profile.writeDirs) {
			if (!within(root, cwd))
				failure(`write root must be inside the admitted working folder: ${root}`);
			if (protectedPaths.some(path => within(path, root)))
				failure(`write root contains store or control material: ${root}`);
		}
		if (!profile.writeDirs.some(root => within(profile.home, root)) || !profile.writeDirs.some(root => within(profile.temp, root)))
			failure('private home and temporary folders must be inside writable roots');
		mkdirSync(store, { recursive: true });
		if (!existsSync(binding))
			writeFileSync(binding, JSON.stringify({ profile: file, sha256: hash, cwd } satisfies BoundProfile) + '\n', { flag: 'wx', mode: 0o600 });
		return new ExecutionConfinement(profile, hash, file, store);
	}
	/** Freeze project context to the admitted files; writable AGENTS.md and skill symlinks never become host reads. */
	resources(settings: SettingsManager): AgentResources {
		const resources = this.#resources;
		return new class extends AgentResources {
			override folder(): FolderResources { return resources; }
		}(settings, this.profile.resourcesDir);
	}
	/** The same core tool set is both offered to the model and checked at execution, including nested calls. */
	permitsTool(name: string): boolean { return CORE_TOOLS.has(name); }
	/** Host-side APIs, including thread/history and file-reading broker tools, require their own scoped adapters. */
	extension(): Extension {
		return defineExtension({ name: 'execution-confinement', hooks: [hook(ToolTask, { beforeTool: (call) => {
						this.#unchanged();
						if (!this.permitsTool(call.name))
							return { block: `${call.name} is outside this worker's admitted execution scope. Host tools could expose prior solution material; use the confined file/shell tools or ask the controller for an admitted capability.` };
						const denied = this.#evidenceOutsideScope(call);
						if (denied)
							return { block: `Evidence path ${denied} is outside the admitted inputs and outputs. Checking a host file is not permission to read or claim that reference material.` };
						return undefined;
					} })] });
	}
	/** Return the same sandboxed filesystem for every call; changing the conversation directory never selects a host fallback. */
	readonly env = ({ cwd = this.profile.cwd }: Pick<EnvTarget, 'cwd'>): ExecutionEnv => {
		if (process.platform !== 'darwin')
			failure('this profile requires macOS sandbox execution');
		if (canonical(cwd) !== this.profile.cwd)
			failure('the conversation changed its admitted working folder');
		this.#unchanged();
		if (this.#remote)
			return this.#remote;
		const policy = join(this.store, 'Execution-Sandbox.sb');
		writeFileSync(policy, sandboxPolicy(this.profile, this.#outputDir), { mode: 0o600 });
		const owner = this;
		const connection = new Connection({ transport: async (token, events) => {
				owner.#unchanged();
				const p = spawn('/usr/bin/sandbox-exec', ['-f', policy, owner.profile.daemon.path, 'serve', '--token', token], { cwd: owner.profile.cwd, env: workerEnvironment(owner.profile), stdio: ['pipe', 'pipe', 'pipe'] });
				p.stdout.on('data', (bytes: Buffer) => events.data(bytes));
				p.stderr.on('data', (bytes: Buffer) => events.log(bytes.toString()));
				p.on('error', error => events.end(error.message));
				p.on('exit', (code, signal) => events.end(`confined daemon ended ${code ?? signal}`));
				return { write: (bytes: Uint8Array) => { p.stdin.write(bytes); }, close: () => { p.stdin.end(); } };
			} });
		this.#connection = connection;
		this.#remote = new class extends RemoteExecutionEnv {
			override async exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context) {
				const workspace = typeof command === 'string' ? /^ryan workspace (open|show)( --json)?$/.exec(command.trim()) : null;
				if (workspace) {
					const identity = options?.env;
					if (!identity?.PI_DURABLE_STORE || canonical(identity.PI_DURABLE_STORE) !== owner.store || !/^pi-[A-Za-z0-9_-]+$/.test(identity?.PI_SESSION_ID ?? '') || !/^\d+$/.test(identity?.PI_DURABLE_CONVERSATION ?? ''))
						failure('workspace command lacks the native caller identity');
					const env = { PATH: `${join(homedir(), '.local/bin')}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: homedir(), PI_SESSION_ID: identity.PI_SESSION_ID, PI_DURABLE_STORE: owner.store, PI_DURABLE_CONVERSATION: identity.PI_DURABLE_CONVERSATION, ...(identity.PI_DURABLE_TASK ? { PI_DURABLE_TASK: identity.PI_DURABLE_TASK } : {}) };
					return owner.#host.exec([join(homedir(), '.local/bin/ryan'), 'workspace', workspace[1]!, ...(workspace[2] ? ['--json'] : [])], { timeout: options?.timeout, onOutput: options?.onOutput, window: options?.window, inheritEnv: false, env }, context);
				}
				const env = workerEnvironment(owner.profile);
				// Native provenance is public metadata; host credentials and prior-run variables are not inherited.
				for (const name of ['PI_SESSION_ID', 'PI_DURABLE_STORE', 'PI_DURABLE_CONVERSATION', 'PI_DURABLE_TASK']) {
					const value = options?.env?.[name];
					if (value !== undefined) env[name] = value;
				}
				return super.exec(command, { ...options, env, inheritEnv: false }, context);
			}
		}({ connection, id: `confined:${this.profileHash}`, cwd: this.profile.cwd });
		return this.#remote;
	};
	/** Close only this worker's command groups and protocol pipe. */
	async cleanup(context: Context): Promise<void> {
		await this.#remote?.cleanup(context);
		this.#connection?.close();
		await this.#host.cleanup(context);
	}
	#unchanged() {
		if (!existsSync(this.#file) || digest(readFileSync(this.#file)) !== this.profileHash)
			failure('the admitted profile is missing or changed');
	}
	#evidenceOutsideScope(call: ToolHookCall): string | undefined {
		if (call.name !== 'work_update')
			return undefined;
		// Arguments have not passed their tool schema yet: this is the model-input trust boundary.
		const evidence = call.arguments.evidence;
		if (!Array.isArray(evidence))
			return undefined;
		for (const row of evidence) {
			if (!row || typeof row !== 'object' || row.kind !== 'file' || typeof row.ref !== 'string')
				continue;
			const path = canonical(row.ref);
			if (![this.profile.cwd, ...this.profile.readDirs, this.#outputDir].some(root => within(path, root)) && !this.profile.readFiles.includes(path) && !this.profile.contextFiles.some(f => f.path === path))
				return path;
		}
		return undefined;
	}
}
function readBinding(input: unknown): BoundProfile {
	const o = record(input, 'stored profile binding');
	return { profile: path(o.profile, 'binding profile'), sha256: hash(o.sha256, 'binding hash'), cwd: path(o.cwd, 'binding cwd') };
}
function record(value: unknown, name: string): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value))
	failure(`${name} is not an object`); return value as Record<string, unknown>; }
function canonical(value: string): string { const p = resolve(value); if (existsSync(p))
	return realpathSync(p); const parent = dirname(p); return parent === p ? p : join(canonical(parent), basename(p)); }
function path(value: unknown, name: string): string { if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0'))
	failure(`${name} must be an absolute path`); return canonical(value); }
function hash(value: unknown, name: string): string { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
	failure(`${name} must be a SHA-256`); return value; }
function paths(value: unknown, name: string): string[] { if (!Array.isArray(value))
	failure(`${name} must be a path list`); return value.map((v, i) => path(v, `${name}[${i}]`)); }
function admitted(value: unknown, name: string): AdmittedFile { const o = record(value, name); return { path: path(o.path, `${name}.path`), sha256: hash(o.sha256, `${name}.sha256`) }; }
function files(value: unknown, name: string): AdmittedFile[] { if (!Array.isArray(value))
	failure(`${name} must be an admitted-file list`); return value.map((v, i) => admitted(v, `${name}[${i}]`)); }
function parseProfile(input: unknown): ExecutionProfile {
	const o = record(input, 'execution profile');
	if (o.schema !== 'throughline.execution-profile.v1')
		failure('unknown execution profile schema');
	if (typeof o.purpose !== 'string' || !o.purpose.trim())
		failure('profile must say what its boundary protects');
	return { schema: o.schema, cwd: realpathSync(path(o.cwd, 'cwd')), resourcesDir: realpathSync(path(o.resourcesDir, 'resourcesDir')), daemon: admitted(o.daemon, 'daemon'), contextFiles: files(o.contextFiles, 'contextFiles'), skillFiles: files(o.skillFiles, 'skillFiles'), readFiles: paths(o.readFiles, 'readFiles'), readDirs: paths(o.readDirs, 'readDirs'), writeDirs: paths(o.writeDirs, 'writeDirs'), home: path(o.home, 'home'), temp: path(o.temp, 'temp'), purpose: o.purpose };
}
function workerEnvironment(p: ExecutionProfile): Record<string, string> { return { PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: p.home, TMPDIR: p.temp, LANG: 'en_US.UTF-8', TZ: 'America/Los_Angeles' }; }
/** Deny by default; the dyld, own-stack and AudioComponent permissions are needed for Node and the real Mac AAC encoder. */
function sandboxPolicy(p: ExecutionProfile, ownOutputDir: string): string {
	// Only this fresh store's generated tool-output receipts are readable, never its binding, database or control files.
	const readDirs = ['/System/Library', '/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld', '/System/Cryptexes/OS/System/Library/dyld', '/usr/lib', '/usr/share', '/usr/bin', '/bin', '/sbin', '/opt/homebrew/Cellar', '/opt/homebrew/lib', '/opt/homebrew/bin', '/private/var/db/timezone', ownOutputDir, ...p.readDirs, ...p.writeDirs];
	const readFiles = ['/', '/System/Volumes/Preboot', '/System/Volumes/Preboot/Cryptexes', '/private/etc/ssl/openssl.cnf', '/opt/homebrew/etc/openssl@3/openssl.cnf', '/dev/null', '/dev/random', '/dev/urandom', '/private/etc/localtime', p.daemon.path, ...p.readFiles, ...p.contextFiles.map(f => f.path), ...p.skillFiles.map(f => f.path)];
	// ESM builtin exports initialize node:os; uname needs the public hostname value as well as the kernel version.
	const sysctls = ['hw.machine', 'hw.model', 'hw.ncpu', 'hw.activecpu', 'hw.memsize', 'hw.logicalcpu', 'hw.physicalcpu', 'hw.pagesize', 'hw.optional.arm64', 'hw.optional.arm.caps', 'hw.pagesize_compat', 'vm.pagesize', 'kern.dyld_flags', 'kern.usrstack', 'kern.usrstack64', 'kern.ostype', 'kern.hostname', 'kern.osrelease', 'kern.osversion', 'kern.version'];
	return `(version 1)\n(deny default)\n(allow process-exec)\n(allow process-fork)\n(allow signal (target same-sandbox))\n(allow mach-lookup (global-name "com.apple.audio.AudioComponentRegistrar"))\n(allow file-read-metadata)\n(allow sysctl-read ${sysctls.map(x => `(sysctl-name ${JSON.stringify(x)})`).join(' ')})\n(allow file-read* ${readDirs.map(x => `(subpath ${JSON.stringify(x)})`).join(' ')} ${readFiles.map(x => `(literal ${JSON.stringify(x)})`).join(' ')})\n(allow file-write* ${p.writeDirs.map(x => `(subpath ${JSON.stringify(x)})`).join(' ')} (literal "/dev/null"))\n`;
}
