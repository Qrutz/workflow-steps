import { proxyActivities, startChild } from "@temporalio/workflow";
const acts = proxyActivities<{ prepare(): Promise<void>; execute(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function runPipeline(): Promise<void> {
  await acts.execute();
}

export async function testRun(): Promise<void> {
  return runPipeline();
}

export async function scheduleRun(): Promise<void> {
  await acts.prepare();
  const child = await startChild(runPipeline, { args: [] });
  await child.result();
}
