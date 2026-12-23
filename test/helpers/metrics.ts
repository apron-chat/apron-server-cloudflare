import { env, runInDurableObject } from 'cloudflare:test';
import { onTestFinished } from 'vitest';
import type { MetricEvent } from '../../src/metrics';

export type MetricPoint = { indexes: string[]; blobs: string[]; doubles: number[] };
type Metered = { runtimeEnv: { METRICS?: unknown } };

/** A METRICS dataset that keeps what is written to it (src/metrics.ts), for an env a test makes itself. */
export function metricSink() {
	const points: MetricPoint[] = [];
	return {
		points,
		of: (event: MetricEvent) => points.filter((point) => point.indexes[0] === event),
		dataset: { writeDataPoint: (point: MetricPoint) => { points.push(point); } },
	};
}

/** Captures the points an object writes from now until `stop`, from inside `runInDurableObject`. */
export function captureMetrics(instance: unknown) {
	const { points, of, dataset } = metricSink();
	(instance as Metered).runtimeEnv.METRICS = dataset;
	return { points, of, stop: () => { delete (instance as Metered).runtimeEnv.METRICS; } };
}

/** `captureMetrics` from outside the object, the suites' shared one or `stub`'s, until the test ends if not stopped before. */
export async function objectMetrics(stub: DurableObjectStub = env.DEMO.getByName('public-demo-v1')) {
	let captured!: ReturnType<typeof captureMetrics>;
	await runInDurableObject(stub, (instance) => { captured = captureMetrics(instance); });
	onTestFinished(captured.stop);
	return captured;
}
