// Fulfilment, changed twice while runs were in flight. Each change sits behind a
// version gate so a run that started on the old code replays the old steps.

import { proxyActivities, patched, deprecatePatch, sleep } from "@temporalio/workflow";
import type * as activities from "./activities";

const { reserveStock, reserveStockV2, pickWarehouse, shipOrder, emailTracking } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });

export async function fulfilOrder(orderId: string): Promise<void> {
  // The tracking mail used to wait an hour. Every run that could replay that is gone.
  deprecatePatch("no-tracking-delay");

  if (patched("warehouse-routing")) {
    const warehouse = await pickWarehouse(orderId);
    await reserveStockV2(orderId, warehouse);
  } else {
    await reserveStock(orderId);
  }

  await shipOrder(orderId);

  const settle = patched("settle-before-mail");
  if (settle) await sleep("5 minutes");
  await emailTracking(orderId);
}
