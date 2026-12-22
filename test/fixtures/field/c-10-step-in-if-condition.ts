import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ mark(id: string): Promise<boolean>; notify(id: string): Promise<void>; check(): Promise<boolean> }>({ startToCloseTimeout: "1 minute" });

const markOne = async (id: string): Promise<boolean> => {
  return await acts.mark(id);
};

export async function conditionStepWorkflow(ids: string[]): Promise<void> {
  if (await acts.check()) {
    await acts.notify("checked");
  }
  for (const id of ids) {
    if (await markOne(id)) {
      await acts.notify(id);
    }
  }
}
