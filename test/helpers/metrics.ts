import { env, runInDurableObject } from 'cloudflare:test';

/** Captures the points the object writes from now on; the returned function gives the `sign_in` ones' details (src/metrics.ts). */
export async function signInPoints(): Promise<() => string[][]> {
	const blobs: string[][] = [];
	await runInDurableObject(env.DEMO.getByName('public-demo-v1'), (instance) => {
		const { runtimeEnv } = instance as unknown as { runtimeEnv: { METRICS?: unknown } };
		runtimeEnv.METRICS = { writeDataPoint: (point: { blobs: string[] }) => { blobs.push(point.blobs); } };
	});
	return () => blobs.filter(([event]) => event === 'sign_in').map((point) => point.slice(1));
}
