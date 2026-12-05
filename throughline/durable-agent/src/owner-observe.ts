// Private read frames never register as ThroughLine control/tool-routing watches.
import type { Socket } from "node:net";
import type { WatchEnd } from "@earendil-works/chord/watch";
import type { ParentProjection, ParentView } from "./parent-view.ts";

type Diagnostic = { code: "FRAME_TOO_LARGE" | "WRITE_TIMEOUT" | "SOURCE_FAILED" | "SOURCE_ENDED" | "VIEW_STOPPED"; reason: string; retryable: boolean };
class WriteFailure extends Error {
 readonly diagnostic: Diagnostic;
 constructor(diagnostic: Diagnostic) { super(diagnostic.reason); this.diagnostic = diagnostic; }
}
const tooLarge: Diagnostic = { code: "FRAME_TOO_LARGE", reason: "Observation exceeds the read socket byte limit; no partial value was sent", retryable: false };
const timeout: Diagnostic = { code: "WRITE_TIMEOUT", reason: "Observer did not consume a frame before the write deadline", retryable: true };
const failed: Diagnostic = { code: "SOURCE_FAILED", reason: "The observation source or listener failed; source contents are omitted", retryable: false };
function diagnostic(end: WatchEnd): Diagnostic {
 if ((end.kind === "failed" || end.kind === "listener_error") && end.error instanceof WriteFailure) return end.error.diagnostic;
 if (end.kind === "failed" || end.kind === "listener_error") return failed;
 if (end.kind === "ended") return { code: "SOURCE_ENDED", reason: "The owning source ended; reconnect to its current owner", retryable: true };
 return { code: "VIEW_STOPPED", reason: "The observation was stopped or cancelled", retryable: false };
}
export type ObservationFrame = {
 kind: "observation";
 id: string;
 event: "snapshot" | "update" | "end";
 store: string;
 conversationId: number;
 revision: number;
 value?: ParentProjection;
 reason?: string;
 code?: Diagnostic["code"];
 retryable?: boolean;
};

/** Socket writes run in an async Chord watch, never in a synchronous Durable observer. */
export async function streamObservation(socket: Socket, id: string, store: string, view: ParentView, limits: { replyBytes: number; replyTimeoutMs: number }): Promise<void> {
 let revision = 0;
 const conversationId = view.value.conversationId;
 const write = (event: ObservationFrame["event"], value?: ParentProjection, end?: Diagnostic): Promise<void> => {
  if (socket.destroyed || socket.writableEnded) return Promise.reject(Error("Observer disconnected"));
  const frame: ObservationFrame = { kind: "observation", id, event, store, conversationId, revision: revision++, ...(value === undefined ? {} : { value }), ...end };
  const text = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(text) > limits.replyBytes) return Promise.reject(new WriteFailure(tooLarge));
  return new Promise((resolve, reject) => {
   const settle = (error?: Error | null) => { clearTimeout(deadline); socket.removeListener("close", disconnected); error ? reject(error) : resolve(); };
   const disconnected = () => settle(Error("Observer disconnected"));
   const deadline = setTimeout(() => { settle(new WriteFailure(timeout)); socket.destroy(); }, limits.replyTimeoutMs);
   socket.once("close", disconnected);
   socket.write(text, settle);
  });
 };
 const close = () => { void view.close().catch(() => undefined); };
 socket.once("close", close);
 try {
  await write("snapshot", view.value);
  // Chord folds pending updates during a slow write: this is current state, not an audit log.
  view.start(value => write("update", value), () => { socket.destroy(); });
  const end = await view.closed;
  if (!socket.destroyed && !socket.writableEnded) { await write("end", undefined, diagnostic(end)); socket.end(); }
 } catch (error) {
  if (!socket.destroyed && !socket.writableEnded) {
   const detail = error instanceof WriteFailure ? error.diagnostic : failed;
   // An error frame has bounded static text, never the exception's possibly sensitive content.
   socket.end(JSON.stringify({ kind: "error", id, code: detail.code, message: detail.reason, retryable: detail.retryable }) + "\n");
  }
 } finally {
  socket.removeListener("close", close);
  await view.close();
  if (!socket.destroyed && !socket.writableEnded) socket.end();
 }
}
