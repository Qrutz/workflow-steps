import { proxyActivities } from "@temporalio/workflow";
import { sendReport } from "#lib/report.ts";
const { runBackup } = proxyActivities<{ runBackup(): Promise<string> }>({ startToCloseTimeout: "1 minute" });
export async function backup(): Promise<void> {
  const r = await runBackup();
  await sendReport(r);
}
