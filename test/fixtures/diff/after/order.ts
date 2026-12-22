// The order workflow after the change: a fraud check is new, the approval window is
// longer, the timer is shorter, and the helper in lib/billing.ts lost a step.

import { proxyActivities, condition, defineSignal, setHandler, sleep } from "@temporalio/workflow";
import type * as activities from "./activities";
import { bill } from "./lib/billing";

const { reserveStock, shipOrder, emailCustomer, releaseStock, checkFraud } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });

export const approveSignal = defineSignal("approve");
export const cancelSignal = defineSignal("cancel");

export async function order(input: { id: string; total: number }): Promise<string> {
  let approved = false;
  let cancelled = false;
  setHandler(approveSignal, () => { approved = true; });
  setHandler(cancelSignal, () => { cancelled = true; });

  await checkFraud(input.id);
  await reserveStock(input.id);
  if (input.total > 1000) {
    const ok = await condition(() => approved, "3 days");
    if (!ok) {
      await releaseStock(input.id);
      return "expired";
    }
  }
  await bill(input.id);
  await shipOrder(input.id);
  await sleep("10 minutes");
  await emailCustomer(input.id);
  return cancelled ? "cancelled" : "done";
}

export async function refund(input: { id: string }): Promise<void> {
  await releaseStock(input.id);
  await emailCustomer(input.id);
}
