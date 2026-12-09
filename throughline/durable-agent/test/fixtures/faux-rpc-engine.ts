// The agent program as the RPC program starts it (`--store <dir> --agent <id> --cwd <dir> ...`), over the scripted fake
// model of faux-approvals-program.ts, for the RPC program's tests (rpc-fork.test.ts; PI_RPC_ENGINE names this file).
const flag = (name: string) => process.argv[process.argv.indexOf(name) + 1]!;
process.argv = [process.argv[0]!, process.argv[1]!, flag("--store"), flag("--cwd")];
await import("./faux-approvals-program.ts");
