import { Client } from "@temporalio/client";

export async function waitForRun(client: Client, workflowId: string): Promise<void> {
  const handle = client.workflow.getHandle(workflowId);
  await handle.result();
}
