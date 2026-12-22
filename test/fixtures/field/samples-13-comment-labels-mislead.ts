import { continueAsNew, sleep } from '@temporalio/workflow';

export async function loop(n: number, pending: string[]): Promise<void> {
  await sleep('1 min'); // this could also be hours or even months
  // carry over any pending requests to the next execution
  if (pending.length > 0) {
    // Must match the arguments expected by `loop`
    await continueAsNew<typeof loop>(n + 1, pending);
  }
}
