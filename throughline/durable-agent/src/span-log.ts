// The harness's own phase record, written beside each store.
//
// Ryan, Dec 2, 2026, thread 708f03b5: "what I'm investigating is what harnesses and compacting .ts tools are firing when
// our agents cross the compacting boundary." Pi Durable reports every task phase as a content-free `pi.durable.phase`
// span (task id and name, phase, outcome) and every admission as `pi.durable.submit` (packages/durable/src/harness/
// telemetry.ts); without a telemetry context they go to the no-op context and are lost. This context writes each span
// when it ends, and each counter add, as one JSON line in `<store>/telemetry/durable-spans.jsonl`. Histograms are not
// written: `pi.durable.phase.duration` repeats each phase span's own duration. A write that fails is logged once and
// never reaches the harness. Design: infra/pi-harness/_meta/durable-span-log-2026-12-02/Design-Note.md in Workbench.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { HarnessOptions } from "@earendil-works/pi-durable";

type TelemetryContext = NonNullable<HarnessOptions["telemetry"]>;
type SpanOptions = Parameters<TelemetryContext["startSpan"]>[0];
type TelemetrySpan = Parameters<Parameters<TelemetryContext["startSpan"]>[1]>[0];
type Metrics = NonNullable<TelemetryContext["metrics"]>;
type Attributes = NonNullable<SpanOptions["attributes"]>;
type Status = Parameters<TelemetrySpan["setStatus"]>[0];

/** The file a store's spans are written to. */
export function spanLogPath(storeDir: string): string {
	return join(storeDir, "telemetry", "durable-spans.jsonl");
}

export function createSpanLog(storeDir: string, log: (line: string) => void = () => {}): TelemetryContext {
	const file = spanLogPath(storeDir);
	let failed = false;
	const write = (record: Record<string, unknown>): void => {
		try {
			mkdirSync(join(storeDir, "telemetry"), { recursive: true });
			appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
		} catch (error) {
			if (!failed) log(`span log not written to ${file}: ${error instanceof Error ? error.message : String(error)}`);
			failed = true;
		}
	};
	const add = (kind: string, name: string) => ({
		add: (value: number, attributes?: Attributes) => write({ metric: name, kind, value, ...(attributes === undefined ? {} : { attributes }) }),
	});
	const metrics: Metrics = {
		counter: (name) => add("counter", name),
		upDownCounter: (name) => add("upDownCounter", name),
		histogram: () => ({ record: () => {} }),
	};
	// An async function runs the callback at once, as the no-op context does, so the harness sees no change in order.
	const start = async <T>(parent: string | undefined, options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> => {
		const started = performance.now();
		const attributes: Attributes = { ...options.attributes };
		const events: { name: string; ms: number; attributes?: Attributes }[] = [];
		let status: Status = { status: "ok" };
		const span: TelemetrySpan = {
			metrics,
			startSpan: (child, inner) => start(options.name, child, inner),
			addLink: () => {},
			addEvent: (name, eventAttributes) => events.push({ name, ms: Math.round(performance.now() - started), ...(eventAttributes === undefined ? {} : { attributes: { ...eventAttributes } }) }),
			setAttributes: (more) => Object.assign(attributes, more),
			setStatus: (next) => { status = next; },
		};
		const end = () => write({
			span: options.name,
			...(parent === undefined ? {} : { parent }),
			ms: Math.round(performance.now() - started),
			attributes,
			...(events.length === 0 ? {} : { events }),
			status: status.status === "ok" ? "ok" : { error: status.error?.name ?? "error", message: status.error?.message?.slice(0, 500) },
		});
		try {
			const value = await callback(span);
			end();
			return value;
		} catch (error) {
			if (status.status === "ok") status = { status: "error", error: { name: "thrown", message: error instanceof Error ? error.message : String(error) } };
			end();
			throw error;
		}
	};
	return { metrics, startSpan: (options, callback) => start(undefined, options, callback) };
}
