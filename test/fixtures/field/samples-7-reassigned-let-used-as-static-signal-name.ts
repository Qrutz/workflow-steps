import { condition, defineSignal, getExternalWorkflowHandle, setHandler } from '@temporalio/workflow';

export const acquired = defineSignal<[string]>('acquired');

export async function release(targetId: string): Promise<void> {
  let releaseSignalName = '';
  setHandler(acquired, (name) => {
    releaseSignalName = name;
  });
  await condition(() => releaseSignalName !== '');
  await getExternalWorkflowHandle(targetId).signal(releaseSignalName);
}
