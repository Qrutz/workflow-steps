import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ lookup(tz: string): Promise<number>; after(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function mapThenAllWorkflow(zones: string[]): Promise<void> {
  const pending = zones.map(async (zone) => {
    await acts.lookup(zone);
  });
  await Promise.all(pending);
  await acts.after();
}
