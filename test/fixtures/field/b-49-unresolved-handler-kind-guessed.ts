import { proxyActivities, setHandler } from "@temporalio/workflow";
// Definitions live in a package the analyser cannot read (not built, or outside the tree).
import { getStateQuery, approveUpdate } from "@acme/not-built/workflows";
const acts = proxyActivities<any>({ startToCloseTimeout: "1m" });

export async function approval(): Promise<void> {
  let state = "pending";
  setHandler(getStateQuery, () => state);
  setHandler(approveUpdate, async (by: string) => {
    await acts.recordApproval(by);
    state = "approved";
  });
  await acts.notify();
}
