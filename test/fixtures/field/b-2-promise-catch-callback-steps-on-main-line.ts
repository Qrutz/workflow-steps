import { proxyActivities } from "@temporalio/workflow";

const { startThing, cleanUpAfterError, notifyStarted } = proxyActivities<{
  startThing(id: string): Promise<{ ok: boolean }>;
  cleanUpAfterError(id: string): Promise<void>;
  notifyStarted(id: string): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function startWithCleanup(id: string): Promise<void> {
  const result = await startThing(id).catch(async (err) => {
    await cleanUpAfterError(id);
    throw err;
  });
  if (result.ok) {
    await notifyStarted(id);
  }
}
