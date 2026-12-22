// A package's work consumed without a plain await: for await, a property stream, a held promise, Promise.all, map, then.
import { Runner, streamText } from 'some-agent-sdk';
import { sleep } from '@temporalio/workflow';
export async function a(p: string) { const runner = new Runner(); for await (const ev of runner.runAsync(p)) { console.log(ev); } }
export async function b(p: string) { const result = streamText({ p }); for await (const chunk of result.textStream) { console.log(chunk); } }
export async function c(p: string) { const runner = new Runner(); const pr = runner.run(p); await sleep(1000); await pr; }
export async function d(p: string) { const runner = new Runner(); const [x, y] = await Promise.all([runner.run(p), runner.run(p)]); }
export async function e(p: string) { const runner = new Runner(); const ps = [1, 2].map((i) => runner.run(p)); await Promise.all(ps); }
export async function f(p: string) { const runner = new Runner(); await runner.run(p).then((x: any) => x); }
export async function g(p: string) { const runner = new Runner(); const r = await Promise.all([1, 2].map(async (i) => { return runner.run(p); })); }
export async function i(p: string) { const runner = new Runner(); const stream = runner.stream(p); await sleep(1); for await (const c of stream) { } }
