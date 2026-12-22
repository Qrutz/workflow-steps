import { CancellationScope, isCancellation, proxyActivities } from '@temporalio/workflow';

const { post, cleanup } = proxyActivities<{ post(): Promise<void>; cleanup(): Promise<void> }>({
  startToCloseTimeout: '1m',
});

export async function postWithCleanup(): Promise<void> {
  try {
    await post();
  } catch (err) {
    if (isCancellation(err)) {
      await CancellationScope.nonCancellable(() => cleanup());
    }
    throw err;
  }
}
