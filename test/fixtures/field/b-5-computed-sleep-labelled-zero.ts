import { proxyActivities, sleep } from "@temporalio/workflow";

const { getDeadline, closeOut } = proxyActivities<{
  getDeadline(): Promise<number>;
  closeOut(): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function waitUntilDeadline(): Promise<void> {
  const deadline = await getDeadline();
  await sleep(Math.max(0, deadline - Date.now()));
  await closeOut();
}
