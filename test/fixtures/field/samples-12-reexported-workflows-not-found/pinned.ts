import { sleep } from '@temporalio/workflow';
export async function pinnedImpl(): Promise<void> {
  await sleep('1 day');
}
