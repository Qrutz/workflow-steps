// A workflow written against a wrapper SDK the analyser has never heard of. The two
// rules in acme.config.json are all it takes to read it.

import { actions, humanApproval } from "@acme/workflow";
import { sleep } from "@temporalio/workflow";

export async function acmeOrder(order: { id: string; total: number }): Promise<void> {
  await actions.reserve(order, "Reserve the stock");
  if (order.total > 1000) {
    const ok = await humanApproval("Large order", { timeout: "1 day" });
    if (!ok) {
      await actions.release(order, "Release the stock");
      return;
    }
  }
  await sleep("10 minutes");
  await actions.ship(order);
}
