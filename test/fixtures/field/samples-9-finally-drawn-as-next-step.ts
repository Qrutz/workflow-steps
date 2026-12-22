import { proxyActivities } from '@temporalio/workflow';

const { work, cleanup } = proxyActivities<{ work(): Promise<void>; cleanup(): Promise<void> }>({
  startToCloseTimeout: '1m',
});

export async function workThenCleanup(): Promise<void> {
  try {
    await work();
  } finally {
    await cleanup();
  }
}
