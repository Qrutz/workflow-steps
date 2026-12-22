import { processRun } from "@acme/workflow-lib/process-run";

export const runFlowWorkflow = async (params: { id: string }): Promise<void> => {
  return await processRun(params);
};

export const runFlow = runFlowWorkflow;
