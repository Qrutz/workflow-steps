import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "../activities";
import type { Transfer } from "../activities";

const { recordLedgerEntry, sendReceipt } = proxyActivities<typeof activities>({ startToCloseTimeout: "30 seconds" });

/** Book the transfer and tell both sides. A helper: the workflow calls it, the diagram shows it as a group. */
export async function settle(t: Transfer): Promise<void> {
  await recordLedgerEntry(t);
  // Receipt to the sender
  await sendReceipt(t.from, t.id);
  // Receipt to the recipient
  await sendReceipt(t.to, t.id);
}
