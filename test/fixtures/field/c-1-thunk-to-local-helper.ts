import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ prepare(): Promise<void>; charge(): Promise<void>; notify(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function thunkWorkflow(): Promise<void> {
  async function runOperation<T>(key: string, op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      throw err;
    }
  }
  await acts.prepare();
  await runOperation("charge", () => acts.charge());
  await acts.notify();
}
