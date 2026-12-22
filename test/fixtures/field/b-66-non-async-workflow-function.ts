import { executeChild, proxyActivities } from "@temporalio/workflow";

const acts = proxyActivities<{
  observe(id: string): Promise<string>;
  finish(id: string): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function recoverable<T>(id: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    await acts.finish(id);
    throw err;
  }
}

export function acquireWorkflow(id: string): Promise<string> {
  return recoverable(id, async () => {
    const s = await acts.observe(id);
    return s;
  });
}

export function reconcileWorkflow(id: string): Promise<string> {
  return recoverable(id, () => executeChild(acquireWorkflow, { args: [id] }));
}
