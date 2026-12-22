import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ send(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function broadcast(): Promise<void> {
  await acts.send();
}
