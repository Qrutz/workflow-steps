import { proxyActivities, sleep } from "@temporalio/workflow";

const work = proxyActivities<{ suggestDocs(key: string): Promise<void> }>({ startToCloseTimeout: "1 minute" });

async function whenFree<T>(start: () => Promise<T>): Promise<T> {
  for (let minutes = 1; ; minutes = Math.min(minutes * 2, 8)) {
    try {
      return await start();
    } catch (error) {
      await sleep(minutes * 60_000);
    }
  }
}

export async function suggestionsWorkflow(key: string): Promise<void> {
  await whenFree(() => work.suggestDocs(key));
}
