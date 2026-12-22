import { executeChild, proxyActivities } from "@temporalio/workflow";
import { childFlow } from "./child";
export { childFlow };
const acts = proxyActivities<{ prepare(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function parentFlow(): Promise<void> {
  await acts.prepare();
  await executeChild(childFlow, { args: [] });
}
