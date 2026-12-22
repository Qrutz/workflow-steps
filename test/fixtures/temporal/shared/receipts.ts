import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "../activities";
import type { TransferDetails } from "../activities";

const { recordLedgerEntry, sendReceipt } = proxyActivities<typeof activities>({ startToCloseTimeout: "30 seconds" });

/** Book the transfer and tell both sides. Called from the workflow, lives in another file. */
export async function settle(details: TransferDetails): Promise<void> {
  await recordLedgerEntry(details, "settled");
  // Receipt to the sender
  await sendReceipt(details.from, details.transferId);
  // Receipt to the recipient
  await sendReceipt(details.to, details.transferId);
}

/** No steps in here: a caller of this is not drawn. */
export function describe(details: TransferDetails): string {
  return `${details.amount} ${details.currency} from ${details.from} to ${details.to}`;
}
