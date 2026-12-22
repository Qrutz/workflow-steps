import { proxyActivities, sleep } from "@temporalio/workflow";
const acts = proxyActivities<{ send(): Promise<number> }>({ startToCloseTimeout: "1 minute" });

export async function computedSleepWorkflow(rate: number): Promise<void> {
  const sent = await acts.send();
  let sleepTime = 0;
  if (rate > 0) {
    sleepTime = Math.max(10, (sent / rate) * 1000);
  }
  if (sleepTime > 0) {
    await sleep(sleepTime);
  }
}
