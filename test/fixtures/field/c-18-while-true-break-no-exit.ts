import { proxyActivities, sleep } from "@temporalio/workflow";
const acts = proxyActivities<{ poll(): Promise<{ status: string }>; use(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function pollWorkflow(): Promise<void> {
  let res = await acts.poll();
  if (res.status === "pending") {
    while (true) {
      await sleep("10 seconds");
      res = await acts.poll();
      if (res.status === "ready") break;
    }
  }
  await acts.use();
}
