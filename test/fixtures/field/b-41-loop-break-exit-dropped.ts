import { sleep } from "@temporalio/workflow";
import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<any>({ startToCloseTimeout: "1m" });

export async function syncLoop(): Promise<void> {
  while (true) {
    const batch = await acts.fetchBatch();
    if (batch.items.length === 0) {
      if (!batch.hasMore) {
        break;
      }
      continue;
    }
    await acts.indexBatch(batch);
  }
  await acts.finish();
}

export async function retryUntilDone(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await acts.attempt();
      break;
    } catch (err) {
      if (attempt === 5) throw err;
      await sleep(1000);
    }
  }
  await acts.afterLoop();
}

export async function plainBreak(): Promise<void> {
  for (;;) {
    await acts.attempt();
    break;
  }
  await acts.afterLoop();
}
