// Finds the records a Claude Code session file holds off its active chain. The file is a tree (each record names its
// parentUuid), not a list: an in-app rewind or an edited prompt starts a new branch and leaves the old one in the file.
// Only the branch that ends at the file's last main-chain message is what the agent last sent to the model.

type ChainRecord = {
	type?: string;
	uuid?: string;
	parentUuid?: string | null;
	logicalParentUuid?: string | null;
	isSidechain?: boolean;
	attachment?: unknown;
};

/**
 * The uuids of main-chain user and assistant records and queued_command attachments that are not on the active chain.
 * The walk starts at the last such record in the file and follows parentUuid, or logicalParentUuid across a compaction
 * boundary (whose parentUuid is null). Records with no uuid are not part of the tree and are never returned.
 * Claude Code writes parentUuid on every message (null at a root); a file whose messages lack the field carries no tree,
 * so it is read in file order and nothing is off-chain.
 */
export function offChainUuids(records: readonly ChainRecord[]): Set<string> {
	const byUuid = new Map<string, ChainRecord>();
	for (const record of records) if (record.uuid !== undefined) byUuid.set(record.uuid, record);
	const messages = records.filter(isChainMessage);
	if (messages.some((record) => record.parentUuid === undefined)) return new Set();
	const onChain = new Set<string>();
	let current: ChainRecord | undefined = messages[messages.length - 1];
	// The set check stops a malformed file whose parent links loop.
	while (current?.uuid !== undefined && !onChain.has(current.uuid)) {
		onChain.add(current.uuid);
		const parent: string | null | undefined = current.parentUuid ?? current.logicalParentUuid;
		current = parent ? byUuid.get(parent) : undefined;
	}
	const off = new Set<string>();
	for (const record of messages) if (!onChain.has(record.uuid!)) off.add(record.uuid!);
	return off;
}

function isChainMessage(record: ChainRecord): boolean {
	if (record.isSidechain || record.uuid === undefined) return false;
	if (record.type === "user" || record.type === "assistant") return true;
	return record.type === "attachment" && (record.attachment as { type?: string } | undefined)?.type === "queued_command";
}
