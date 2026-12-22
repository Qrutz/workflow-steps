import { proxyActivities } from "@temporalio/workflow";

const { startVm, stopVm } = proxyActivities<{
  startVm(id: string): Promise<void>;
  stopVm(id: string): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function startVmWorkflow(id: string): Promise<void> {
  await startVm(id);
}

export async function stopVmWorkflow(id: string): Promise<void> {
  await stopVm(id);
}
