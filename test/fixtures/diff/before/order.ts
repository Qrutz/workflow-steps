// The order workflow before the change. test/diff.ts compares it with ../after/order.ts.

import { proxyActivities, condition, defineSignal, setHandler, sleep } from "@temporalio/workflow";
import type * as activities from "./activities";
import { bill } from "./lib/billing";

const { reserveStock, shipOrder, emailCustomer, releaseStock } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });

export const approveSignal = defineSignal("approve");

export async function order(input: { id: string; total: number }): Promise<string> {
  let approved = false;
  setHandler(approveSignal, () => { approved = true; });

  await reserveStock(input.id);
  if (input.total > 1000) {
    const ok = await condition(() => approved, "1 day");
    if (!ok) {
      await releaseStock(input.id);
      return "expired";
    }
  }
  await bill(input.id);
  await shipOrder(input.id);
  await sleep("1 hour");
  await emailCustomer(input.id);
  return "done";
}

export async function refund(input: { id: string }): Promise<void> {
  await releaseStock(input.id);
  await emailCustomer(input.id);
}
