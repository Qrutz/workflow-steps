// Start an export in another system and poll until it is done, backing off between
// looks. A cancel stops the remote job too.

import { proxyActivities, proxyLocalActivities, sleep, CancellationScope, isCancellation } from "@temporalio/workflow";
import type * as activities from "./activities";
import { auditTrail } from "./missing/audit";

const remote = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute", retry: { maximumAttempts: 3 } });
const local = proxyLocalActivities<typeof activities>({ startToCloseTimeout: "5 seconds" });

const MAX_POLLS = 60;

async function waitBeforeNextLook(attempt: number): Promise<void> {
  const seconds = Math.min(300, 5 * 2 ** attempt);
  await sleep(seconds * 1000);
}

export async function exportDataset(datasetId: string, hook?: keyof typeof activities): Promise<string> {
  const verbose = await local.readFeatureFlag("verbose-exports");
  const jobId = await remote.startExport(datasetId);

  try {
    for (let attempt = 0; attempt < MAX_POLLS; attempt++) {
      // Is the export finished?
      const status = await remote.getExportStatus(jobId);
      if (status === "done") {
        const url = await remote.downloadExport(jobId);
        if (hook) {
          // Whatever the caller asked to run afterwards: not knowable from the source.
          await (remote as Record<string, (...args: unknown[]) => Promise<unknown>>)[hook](url);
        }
        await auditTrail(datasetId, url);
        return url;
      }
      if (status === "failed") throw new Error(`export ${jobId} failed`);
      await waitBeforeNextLook(attempt);
    }
    throw new Error(`export ${jobId} did not finish after ${MAX_POLLS} looks`);
  } catch (err) {
    if (isCancellation(err)) {
      await CancellationScope.nonCancellable(() => remote.cancelExport(jobId));
    }
    if (verbose) await remote.notifySupport(`export ${jobId} stopped`);
    throw err;
  }
}
