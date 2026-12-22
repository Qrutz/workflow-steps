import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<any>({ startToCloseTimeout: "1m" });

// A workflow does not have to be declared async. This one returns the activity's promise.
export function cleanupWorkflow(days: number): Promise<number> {
  return acts.deleteOlderThan(days);
}

// Same with an arrow function.
export const purgeWorkflow = (days: number): Promise<number> => acts.purge(days);
