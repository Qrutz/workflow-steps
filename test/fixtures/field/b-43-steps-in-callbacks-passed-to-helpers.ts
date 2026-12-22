import { defineSignal, proxyActivities, startChild } from "@temporalio/workflow";
const acts = proxyActivities<any>({ startToCloseTimeout: "1m" });

// Shape 1: branch work wrapped in closures and run by a local pool helper.
async function runPool<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = [];
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export async function fanOut(branches: string[]): Promise<void> {
  await acts.split();
  const tasks = branches.map((b) => async () => {
    await acts.runBranch(b);
  });
  await runPool(tasks, 4);
  await acts.join();
}

// Shape 2: a child signal sent from a callback handed to a local helper.
export const cancelSig = defineSignal("cancel");
export async function payment(): Promise<void> {}

export async function parent(cancelRequested: boolean): Promise<void> {
  const child = await startChild(payment, { workflowId: "p" });
  const forward = (send: (c: typeof child) => Promise<void>) => {
    void send(child);
  };
  if (cancelRequested) {
    forward((c) => c.signal(cancelSig));
  }
  await child.result();
}
