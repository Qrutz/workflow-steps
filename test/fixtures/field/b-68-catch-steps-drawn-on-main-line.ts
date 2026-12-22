import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ finish(): Promise<void> }>({ startToCloseTimeout: "1 minute" });
export async function wf(fetchSomething: () => Promise<number>): Promise<number> {
  try {
    return await fetchSomething();
  } catch (err) {
    await acts.finish();
    throw err;
  }
}
