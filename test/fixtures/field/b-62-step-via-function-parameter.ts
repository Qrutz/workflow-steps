import { proxyActivities } from "@temporalio/workflow";

const acts = proxyActivities<{
  renewLease(id: string): Promise<void>;
  runStep(id: string, key: string): Promise<{ again: boolean }>;
  plan(id: string): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

async function withRetries<T>(
  op: () => Promise<T>,
  before: (id: string) => Promise<void>,
  id: string,
): Promise<T> {
  await before(id);
  return await op();
}

export async function runPlan(id: string, keys: string[]): Promise<void> {
  await acts.plan(id);
  for (const key of keys) {
    await withRetries(() => acts.runStep(id, key), acts.renewLease, id);
  }
}
