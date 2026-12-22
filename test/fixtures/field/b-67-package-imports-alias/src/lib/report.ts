import { proxyActivities } from "@temporalio/workflow";
const { deliverReport } = proxyActivities<{ deliverReport(r: string): Promise<void> }>({ startToCloseTimeout: "1 minute" });
export async function sendReport(r: string): Promise<void> {
  await deliverReport(r);
}
