import { executeChild, startChild, proxyActivities } from "@temporalio/workflow";

const { reserve, deleteFiles, markArchived } = proxyActivities<{
  reserve(id: string): Promise<void>;
  deleteFiles(id: string): Promise<void>;
  markArchived(id: string): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function deleteFilesWorkflow(id: string): Promise<void> {
  await deleteFiles(id);
  await markArchived(id);
}

export async function archive(id: string, wait: boolean): Promise<void> {
  await reserve(id);
  const run = wait ? executeChild : startChild;
  await run(deleteFilesWorkflow, { args: [id] });
}
