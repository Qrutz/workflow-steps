import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<{ send(): Promise<boolean>; sync(): Promise<void>; record(): Promise<void>; finish(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function breakInSwitchWorkflow(kinds: string[]): Promise<void> {
  for (const kind of kinds) {
    switch (kind) {
      case "message": {
        const ok = await acts.send();
        if (!ok) {
          break;
        }
        await acts.sync();
        break;
      }
      default:
        break;
    }
    await acts.record();
  }
  await acts.finish();
}
