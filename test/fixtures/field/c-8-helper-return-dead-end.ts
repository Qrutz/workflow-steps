import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ plan(): Promise<{ deleted: boolean }>; purge(): Promise<void>; tidy(): Promise<void>; summary(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

async function cleanUp(): Promise<void> {
  const p = await acts.plan();
  if (p.deleted) {
    await acts.purge();
    return;
  }
  await acts.tidy();
}

export async function deadEndWorkflow(): Promise<void> {
  await cleanUp();
  await acts.summary();
}
