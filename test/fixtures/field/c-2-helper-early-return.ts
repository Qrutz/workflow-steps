import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ first(): Promise<void>; audit(): Promise<void>; last(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

async function maybeAudit(enabled: boolean): Promise<void> {
  if (!enabled) return;
  await acts.audit();
}

export async function earlyReturnWorkflow(enabled: boolean): Promise<void> {
  await acts.first();
  await maybeAudit(enabled);
  await acts.last();
}
