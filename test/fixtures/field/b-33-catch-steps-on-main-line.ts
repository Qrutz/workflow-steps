import { proxyActivities } from "@temporalio/workflow";
import { runBatch } from "@acme/batch-runner";

const acts = proxyActivities<{ failBatch(id: string): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function batchWorkflow(id: string): Promise<void> {
  try {
    await runBatch(id);
  } catch (error) {
    await acts.failBatch(id);
  }
}
