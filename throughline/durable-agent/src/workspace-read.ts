// A pinned conversation's saved work, read from one SQLite snapshot without opening a writer Harness.
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { arr, bool, compile, int, lit, map, nullable, nul, num, obj, oneOf, opt, recursive, str, union } from "@earendil-works/pi-schema";
import type { ConversationId, DocumentRecord, TaskOutcome } from "@earendil-works/pi-durable";
import { SqliteStorage, type SqliteDatabase, type SqliteExecutor, type SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ReadRefused } from "./owner-read.ts";
import { readableSchemaVersion, storeLocation } from "./store-read.ts";
import { WorkDoc, WorkTask, type WorkState } from "./work.ts";

/** A named, non-writing snapshot failure. */
export class WorkReadError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

const idField = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const evidenceField = obj({ kind: oneOf(["entry", "file", "url"]), ref: str(), note: str(), check: oneOf(["entry-visible", "file-exists", "reference-only"]) }, { open: true });
// Check the supported fields without coercion. Extra source fields are ignored by the explicit projection below.
const workStateFields = compile(obj({ items: map(obj({
	id: str(), parent: nullable(str()), title: str(), deliverable: str(),
	source: nullable(obj({ entryId: nullable(idField), conversationId: idField, quote: str() }, { open: true })),
	status: oneOf(["open", "blocked", "met", "cancelled"]), progress: str(), evidence: arr(evidenceField),
	blocker: nullable(obj({ who: str(), owes: str(), to: str(), blockedBy: str() }, { open: true })),
	taskId: idField, revision: int({ minimum: 1 }), wake: int({ minimum: 0 }), runtimeIssue: nullable(str()),
	runtimeOutcome: nullable(oneOf(["completed", "failed", "aborted", "orphaned", "faulted", "missing"])),
	mutations: map(obj({ taskId: idField, settlement: nullable(oneOf(["met", "cancelled"])), outcome: oneOf(["pending", "applied", "interrupted"]) }, { open: true })),
	requested: nullable(obj({ status: oneOf(["met", "cancelled"]), progress: str(), evidence: arr(evidenceField), mutation: str() }, { open: true })),
	origin: opt(obj({ from: oneOf(["ryan", "agent", "scheduled", "page"]), submissionId: idField, threadId: nullable(str()), adoptedBy: nullable(str()), reminded: bool() }, { open: true })),
	delegation: opt(obj({ taskId: str(), link: nullable(str()) }, { open: true })),
}, { open: true })) }, { open: true }));
const taskAddressFields = { id: idField, conversationId: idField, kind: str(), owner: opt(idField) };
const taskAddress = compile(obj(taskAddressFields, { open: true }));
const workTaskFields = compile(obj({ ...taskAddressFields, abortRequested: bool(), state: obj({ status: oneOf(["pending", "running", "waiting", "sleeping", "completing", "terminal"]) }, { open: true }) }, { open: true }));
// Storage.task returns TaskOutcome<JsonValue>; result and error.detail are intentionally structured native data.
const jsonField = recursive<JsonValue>("workSnapshotJson", (self) => union([nul(), str(), bool(), num(), arr(self), map(self)]));
const taskErrorField = obj({ message: str(), detail: opt(jsonField) }, { open: true });
const outcomeFields = compile(union([
	obj({ status: lit("completed"), result: jsonField }, { open: true }),
	obj({ status: lit("failed"), error: taskErrorField, result: opt(jsonField) }, { open: true }),
	obj({ status: lit("aborted"), reason: opt(str()), result: opt(jsonField) }, { open: true }),
	obj({ status: lit("orphaned"), reason: str() }, { open: true }),
	obj({ status: lit("faulted"), error: taskErrorField }, { open: true }),
]));

function projectOutcome(value: unknown): TaskOutcome<JsonValue> {
	if (!outcomeFields.check(value)) throw new WorkReadError("READ_INCOMPLETE", "A recorded task outcome has invalid fields; no unvalidated snapshot was returned.");
	switch (value.status) {
		case "completed": return { status: value.status, result: value.result };
		case "aborted": return { status: value.status, ...(value.reason === undefined ? {} : { reason: value.reason }), ...(value.result === undefined ? {} : { result: value.result }) };
		case "orphaned": return { status: value.status, reason: value.reason };
		case "failed":
		case "faulted": {
			const error = { message: value.error.message, ...(value.error.detail === undefined ? {} : { detail: value.error.detail }) };
			return value.status === "failed" ? { status: value.status, error, ...(value.result === undefined ? {} : { result: value.result }) } : { status: value.status, error };
		}
	}
}

/** Read the complete retained work of exactly one conversation in one SQLite read transaction. */
export async function readWorkSnapshot(store: string, conversationId: number) {
	if (!store.trim() || !Number.isSafeInteger(conversationId) || conversationId < 1)
		throw new WorkReadError("BAD_INPUT", "store and positive conversation are required");
	let location: ReturnType<typeof storeLocation>;
	try {
		location = storeLocation(resolve(store));
	} catch (error) {
		if (error instanceof ReadRefused && error.code === "BAD_LINK") throw new WorkReadError("BAD_INPUT", error.message);
		throw new WorkReadError("STORE_UNREADABLE", "The store location could not be read.");
	}
	if (location.conversationId !== undefined && location.conversationId !== conversationId)
		throw new WorkReadError("BAD_INPUT", "store link and --conversation name different conversations");
	return withWorkReadSnapshot(store, async (storage, schemaVersion) => {
		const id = conversationId as ConversationId;
		if ((await storage.conversation(id, BACKGROUND_CONTEXT)) === undefined)
			throw new WorkReadError("CONVERSATION_NOT_FOUND", `no conversation ${conversationId} in ${location.folder}`);
		const last = await storage.scanEntries({ conversationId: id, order: "descending" }, 1, undefined, BACKGROUND_CONTEXT);
		let record: DocumentRecord | undefined;
		let cursor: Parameters<SqliteStorage["scanDocuments"]>[2];
		do {
			const page = await storage.scanDocuments(
				{ scope: { kind: "conversation", conversationId: id }, at: "current" },
				500,
				cursor,
				BACKGROUND_CONTEXT,
			);
			for (const item of page.items)
				if (item.kind === WorkDoc.definition.kind && item.key === undefined && (record === undefined || item.createdAt > record.createdAt))
					record = item;
			cursor = page.next;
		} while (cursor !== undefined);
		const doc = record === undefined ? undefined : await storage.document(record.id, "current", BACKGROUND_CONTEXT);
		if (record !== undefined && doc === undefined)
			throw new WorkReadError("READ_INCOMPLETE", "the work document disappeared during the read");
		if (doc !== undefined && doc.version !== WorkDoc.definition.version)
			throw new WorkReadError("SCHEMA_UNSUPPORTED", "The stored work-document version is not supported by this reader.");
		if (doc !== undefined && !workStateFields.check(doc.value))
			throw new WorkReadError("READ_INCOMPLETE", "The saved work has invalid fields; no unvalidated snapshot was returned.");
		const state = doc?.value as WorkState | undefined;
		if (Object.entries(state?.items ?? {}).some(([key, item]) => key !== item.id))
			throw new WorkReadError("READ_INCOMPLETE", "The saved work has inconsistent item identities; no unvalidated snapshot was returned.");
		const saved = Object.values(state?.items ?? {});
		const gaps: { kind: string; subject_id: string; detail: string }[] = [];
		const relationships: { kind: string; subject_id: string; target_id: string }[] = [];
		const ids = new Set(saved.map((item) => item.id));
		// Only tasks referenced by this WorkDoc are admitted; each is read once even when items share it.
		const tasks = new Map<number, Awaited<ReturnType<SqliteStorage["task"]>>>();
		for (const item of saved) {
			const id = Number(item.taskId);
			if (!tasks.has(id)) {
				const task = await storage.task(item.taskId, BACKGROUND_CONTEXT);
				if (task !== undefined && (!taskAddress.check(task) || Number(task.id) !== id))
					throw new WorkReadError("READ_INCOMPLETE", "A referenced task has invalid identity fields; no unvalidated snapshot was returned.");
				tasks.set(id, task);
			}
		}
		const items = [];
		for (const item of saved) {
			if (item.parent !== null) {
				relationships.push({ kind: "work_parent", subject_id: item.id, target_id: item.parent });
				if (!ids.has(item.parent))
					gaps.push({
						kind: "work_parent_unavailable",
						subject_id: item.id,
						detail: `No work item ${item.parent} is recorded in this document.`,
					});
			}
			if (item.source === null && item.parent === null)
				gaps.push({ kind: "source_unrecorded", subject_id: item.id, detail: "No source is recorded for this item." });
			else if (item.source !== null && item.source.entryId === null)
				gaps.push({ kind: "source_entry_unrecorded", subject_id: item.id, detail: "The source entry id is not recorded." });
			if (item.status === "met" && item.evidence.length === 0)
				gaps.push({ kind: "evidence_unrecorded", subject_id: item.id, detail: "No evidence is recorded for this met item." });
			const task = tasks.get(Number(item.taskId));
			if (task?.owner !== undefined) {
				const owner = Number(task.owner);
				relationships.push({ kind: "task_owner", subject_id: String(task.id), target_id: String(owner) });
				if (!tasks.has(owner))
					gaps.push({ kind: "task_owner_unverified", subject_id: item.id, detail: `Owner task ${owner} is outside the WorkDoc-linked task set; its existence was not checked.` });
				else if (tasks.get(owner) === undefined)
					gaps.push({ kind: "task_owner_unavailable", subject_id: item.id, detail: `No owner task record was returned for ${owner}.` });
			}
			let taskView = null;
			if (task === undefined)
				gaps.push({
					kind: "task_record_unavailable",
					subject_id: item.id,
					detail: `No task record was returned for ${Number(item.taskId)}.`,
				});
			else if (task.kind !== WorkTask.definition.name)
				gaps.push({
					kind: "task_kind_unsupported",
					subject_id: item.id,
					detail: `Task ${Number(item.taskId)} has kind ${task.kind}, not ${WorkTask.definition.name}.`,
				});
			else {
				if (!workTaskFields.check(task))
					throw new WorkReadError("READ_INCOMPLETE", "A referenced work task has invalid fields; no unvalidated snapshot was returned.");
				taskView = {
					id: Number(task.id),
					conversationId: Number(task.conversationId),
					kind: task.kind,
					owner: task.owner === undefined ? null : Number(task.owner),
					status: task.state.status,
					abortRequested: task.abortRequested,
					outcome: task.state.status === "terminal" || task.state.status === "completing" ? projectOutcome(task.state.outcome) : null,
				};
			}
			items.push({
				id: item.id,
				parent: item.parent,
				title: item.title,
				deliverable: item.deliverable,
				source:
					item.source === null
						? null
						: { entryId: item.source.entryId, conversationId: item.source.conversationId, quote: item.source.quote },
				status: item.status,
				progress: item.progress,
				evidence: item.evidence.map(({ kind, ref, note, check }) => ({ kind, ref, note, check })),
				blocker:
					item.blocker === null
						? null
						: { who: item.blocker.who, owes: item.blocker.owes, to: item.blocker.to, blockedBy: item.blocker.blockedBy },
				taskId: Number(item.taskId),
				revision: item.revision,
				wake: item.wake,
				runtimeIssue: item.runtimeIssue,
				runtimeOutcome: item.runtimeOutcome,
				mutations: Object.fromEntries(
					Object.entries(item.mutations).map(([key, value]) => [
						key,
						{ taskId: Number(value.taskId), settlement: value.settlement, outcome: value.outcome },
					]),
				),
				requested:
					item.requested === null
						? null
						: {
								status: item.requested.status,
								progress: item.requested.progress,
								evidence: item.requested.evidence.map(({ kind, ref, note, check }) => ({ kind, ref, note, check })),
								mutation: item.requested.mutation,
							},
				...(item.origin === undefined
					? {}
					: {
							origin: {
								from: item.origin.from,
								submissionId: item.origin.submissionId,
								threadId: item.origin.threadId,
								adoptedBy: item.origin.adoptedBy,
								reminded: item.origin.reminded,
							},
							from: item.origin.from,
						}),
				...(item.delegation === undefined ? {} : { delegation: { taskId: item.delegation.taskId, link: item.delegation.link } }),
				settlementRequested: item.requested?.status ?? null,
				task: taskView,
			});
		}
		return {
			identity: {
				schema_version: "pi-durable-work-snapshot.v1",
				store: location.folder,
				conversation_id: conversationId,
				source_schema_version: schemaVersion,
				read_at: new Date().toISOString(),
				last_entry_id: last.items[0] === undefined ? null : Number(last.items[0].id),
				consistency: "sqlite-read-transaction",
				binding: "explicit-pinned",
			},
			work_doc: doc === undefined ? "missing" : saved.length === 0 ? "empty" : "present",
			items,
			relationships,
			gaps,
		};
	});
}

/** Run storage reads inside one read-only SQLite transaction; storage is invalid after the callback returns. */
export async function withWorkReadSnapshot<T>(
	store: string,
	read: (storage: SqliteStorage, schemaVersion: number) => Promise<T>,
): Promise<T> {
	let location: ReturnType<typeof storeLocation>;
	try {
		location = storeLocation(resolve(store));
		statSync(location.file);
	} catch (error) {
		if (error instanceof ReadRefused && error.code === "BAD_LINK") throw new WorkReadError("BAD_INPUT", error.message);
		const code = (error as NodeJS.ErrnoException).code;
		const missing = code === "ENOENT" || code === "ENOTDIR";
		throw new WorkReadError(missing ? "STORE_NOT_FOUND" : "STORE_UNREADABLE", missing ? "The store file does not exist." : "The store location could not be read.");
	}
	let database: Awaited<ReturnType<typeof openNodeSqliteDatabase>>;
	try {
		database = await openNodeSqliteDatabase(location.file, { mode: "read-only" });
	} catch {
		throw new WorkReadError("STORE_UNREADABLE", "The store could not be opened read-only.");
	}
	try {
		return await database.transaction(async (executor) => {
			let schemaVersion = 0;
			const storage = await SqliteStorage.open(transactionDatabase(executor), {
				schemaStep: async (db, schema) => {
					schemaVersion = await readableSchemaVersion(db, schema);
				},
			});
			try {
				return await read(storage, schemaVersion);
			} finally {
				await storage.close(BACKGROUND_CONTEXT);
			}
		});
	} catch (error) {
		if (error instanceof WorkReadError) throw error;
		if (error instanceof ReadRefused)
			throw new WorkReadError(error.code === "SCHEMA_VERSION" ? "SCHEMA_UNSUPPORTED" : "STORE_UNREADABLE", error.code === "SCHEMA_VERSION" ? "The store schema version is not supported by this reader." : "The source is not a readable supported store.");
		throw new WorkReadError("READ_INCOMPLETE", "The saved work could not be read completely; no partial snapshot was returned.");
	} finally {
		await database.close();
	}
}

// Storage's document materializer starts a transaction; bind that operation to the already-open snapshot instead of
// waiting on the outer database queue. The executor and this facade cannot outlive the outer transaction callback.
function transactionDatabase(executor: SqliteExecutor): SqliteDatabase {
	const refuse = async (): Promise<never> => {
		throw new Error("work snapshot is read-only");
	};
	const readOnly: SqliteExecutor = {
		exec: refuse,
		run: refuse,
		runCounted: refuse,
		get: <T extends object>(sql: string, ...params: SqliteValue[]) => executor.get<T>(sql, ...params),
		all: <T extends object>(sql: string, ...params: SqliteValue[]) => executor.all<T>(sql, ...params),
	};
	return { ...readOnly, transaction: <T>(callback: (tx: SqliteExecutor) => Promise<T>) => callback(readOnly), close: async () => {} };
}

/** Write exactly one success or typed failure object for the native command. */
export async function workReadCommand(store: string, conversation: string | undefined): Promise<number> {
	let value: unknown;
	let exit = 0;
	try {
		if (conversation === undefined || !/^[1-9]\d*$/.test(conversation) || !Number.isSafeInteger(Number(conversation)))
			throw new WorkReadError("BAD_INPUT", "--conversation must be a positive integer");
		value = await readWorkSnapshot(store, Number(conversation));
	} catch (error) {
		const failure =
			error instanceof WorkReadError ? error : new WorkReadError("READ_INCOMPLETE", "The saved work could not be read completely; no partial snapshot was returned.");
		value = { code: failure.code, message: failure.message };
		exit = failure.code === "BAD_INPUT" ? 2 : 1;
	}
	await new Promise<void>((done, fail) => {
		process.stdout.write(`${JSON.stringify(value)}\n`, (error) => (error ? fail(error) : done()));
	});
	return exit;
}
