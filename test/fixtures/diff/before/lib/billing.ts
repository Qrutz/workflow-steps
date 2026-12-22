import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "../activities";

const { chargeCard, writeInvoice } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });

/** A helper in another file. The diff has to read it at the same version as the workflow. */
export async function bill(id: string): Promise<void> {
  await chargeCard(id);
  await writeInvoice(id);
}
