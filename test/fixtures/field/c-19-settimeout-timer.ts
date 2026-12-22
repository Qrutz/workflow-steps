import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ process(id: string): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function throttledWorkflow(ids: string[]): Promise<void> {
  for (const id of ids) {
    await acts.process(id);
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
}
