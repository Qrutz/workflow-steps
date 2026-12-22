import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ work(): Promise<void> }>({ startToCloseTimeout: "1 minute" });
export async function childFlow(): Promise<void> {
  await acts.work();
}
