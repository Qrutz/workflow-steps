import { proxyActivities } from "@temporalio/workflow";

type Acts = { explain(id: string): Promise<void> };

const quick = proxyActivities<Acts>({ startToCloseTimeout: "1 minute" });
const slow = proxyActivities<Acts>({ startToCloseTimeout: "10 minutes" });

export async function explainWorkflow(id: string, urgent: boolean): Promise<void> {
  await (urgent ? quick : slow).explain(id);
}
