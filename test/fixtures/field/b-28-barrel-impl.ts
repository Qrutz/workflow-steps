import { proxyActivities } from "@temporalio/workflow";

const acts = proxyActivities<{ a(): Promise<void>; b(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function workflowA(): Promise<void> {
  await acts.a();
}

export async function workflowB(): Promise<void> {
  await acts.b();
}
