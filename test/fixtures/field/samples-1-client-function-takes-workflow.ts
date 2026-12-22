import { condition, defineSignal, setHandler } from '@temporalio/workflow';
import type { Client } from '@temporalio/client';

export const done = defineSignal('done');

export async function realWorkflow(): Promise<void> {
  let finished = false;
  setHandler(done, () => {
    finished = true;
  });
  await condition(() => finished);
}

export async function startIt(client: Client) {
  return client.workflow.start(realWorkflow, { taskQueue: 'q', workflowId: 'x' });
}
