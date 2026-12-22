import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "../activities/sync";
const acts = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });

export async function syncAccount(id: string): Promise<void> {
  let cursor = await acts.syncAccount(id);
  while (cursor) {
    cursor = await acts.syncAccount(cursor);
  }
}
