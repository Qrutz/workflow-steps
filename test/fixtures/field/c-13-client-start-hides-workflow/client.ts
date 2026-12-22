import { Client } from "@temporalio/client";
import { broadcast } from "./workflow";

export async function startBroadcast(client: Client): Promise<void> {
  await client.workflow.start(broadcast, { taskQueue: "default", workflowId: "b-1" });
}
