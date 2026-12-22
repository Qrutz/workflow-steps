import type { Client } from "@temporalio/client";
import { startVmWorkflow, stopVmWorkflow } from "./workflows";

export const exerciseVm = async (client: Client, taskQueue: string): Promise<void> => {
  await client.workflow.execute(startVmWorkflow, { workflowId: "a", taskQueue, args: ["vm-1"] });
  await client.workflow.execute(stopVmWorkflow, { workflowId: "b", taskQueue, args: ["vm-1"] });
};
