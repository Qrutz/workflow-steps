import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ work(): Promise<void>; recordFailure(): Promise<void>; cleanup(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function finallyWorkflow(): Promise<void> {
  try {
    await acts.work();
  } catch (err) {
    await acts.recordFailure();
    throw err;
  } finally {
    await acts.cleanup();
  }
}
