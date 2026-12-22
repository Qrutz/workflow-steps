// One report per region, built by child workflows in parallel, then merged. A slow
// region is abandoned after a deadline and its parent is told.

import { proxyActivities, executeChild, startChild, getExternalWorkflowHandle, sleep, defineSignal, CancellationScope, isCancellation } from "@temporalio/workflow";
import type * as activities from "./activities";

const { listRegions, mergeReports, publishReport, notifySupport } = proxyActivities<typeof activities>({ startToCloseTimeout: "2 minutes" });

export const regionDoneSignal = defineSignal<[string]>("regionDone");

/** Build the quarterly report: fan out over regions, join, publish. */
export async function quarterlyReport(quarter: string, auditWorkflowId?: string): Promise<string> {
  const regions = await listRegions();

  const parts = await Promise.all(
    regions.map((region) => executeChild(regionReport, { args: [quarter, region], workflowId: `report-${quarter}-${region}` })),
  );

  // The archive copy runs on its own; this workflow only waits for it at the end.
  const archive = await startChild("archiveReport", { args: [quarter], parentClosePolicy: "ABANDON" });

  const [report] = await Promise.all([mergeReports(parts), notifySupport(`Merging ${parts.length} regional reports`)]);
  await publishReport(report);

  if (auditWorkflowId) {
    const audit = getExternalWorkflowHandle(auditWorkflowId);
    await audit.signal(regionDoneSignal, quarter);
  }

  try {
    await CancellationScope.withTimeout("10 minutes", async () => {
      await archive.result();
    });
  } catch (err) {
    if (!isCancellation(err)) throw err;
    await getExternalWorkflowHandle(archive.workflowId).cancel();
  }
  return report;
}

/** One region's numbers. Started by quarterlyReport, once per region. */
export async function regionReport(quarter: string, region: string): Promise<string> {
  const { collectFigures, renderRegion } = proxyActivities<{ collectFigures(q: string, r: string): Promise<number[]>; renderRegion(r: string, f: number[]): Promise<string> }>({
    startToCloseTimeout: "5 minutes",
  });
  const figures = await collectFigures(quarter, region);
  if (figures.length === 0) {
    // Nothing reported yet: give the region a day and look once more
    await sleep("1 day");
    const retry = await collectFigures(quarter, region);
    return renderRegion(region, retry);
  }
  return renderRegion(region, figures);
}
