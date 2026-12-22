import { proxyActivities, sleep } from "@temporalio/workflow";
const acts = proxyActivities<{ getPeriod(): Promise<number>; done(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

async function retryExponential(opts: { sleep: (ms: number) => Promise<void>; check: () => Promise<boolean> }): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await opts.check()) return true;
    await opts.sleep(1000 * 2 ** attempt);
  }
  return false;
}

export async function retryThunkWorkflow(after: number): Promise<void> {
  await retryExponential({
    sleep,
    check: async () => (await acts.getPeriod()) > after,
  });
  await acts.done();
}
