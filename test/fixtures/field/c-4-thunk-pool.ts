import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ start(): Promise<void>; analyse(kind: string): Promise<void>; finish(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

async function runWithLimit<T>(thunks: Array<() => Promise<T>>, limit: number): Promise<void> {
  const inFlight = new Set<Promise<void>>();
  for (const thunk of thunks) {
    const slot: Promise<void> = thunk().then(() => { inFlight.delete(slot); });
    inFlight.add(slot);
    if (inFlight.size >= limit) await Promise.race(inFlight);
  }
  await Promise.allSettled(inFlight);
}

export async function poolWorkflow(kinds: string[]): Promise<void> {
  await acts.start();
  const lanes = kinds.map((kind) => () => acts.analyse(kind));
  await runWithLimit(lanes, 2);
  await acts.finish();
}
