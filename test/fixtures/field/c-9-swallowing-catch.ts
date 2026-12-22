import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ attempt(): Promise<void>; confirm(): Promise<void>; recordError(): Promise<void>; after(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function swallowWorkflow(): Promise<void> {
  try {
    await acts.attempt();
    await acts.confirm();
  } catch {
    await acts.recordError();
  }
  await acts.after();
}
