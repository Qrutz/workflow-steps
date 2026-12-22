import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<any>({ startToCloseTimeout: "1m" });
export async function orderWorkflow(id: string): Promise<void> {
  await acts.charge(id);
}
