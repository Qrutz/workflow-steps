import { executeChild, proxyActivities, sleep } from '@temporalio/workflow';

const { process, notify } = proxyActivities<{ process(): Promise<void>; notify(): Promise<void> }>({
  startToCloseTimeout: '1m',
});

export async function child(): Promise<void> {
  await process();
}

export async function fanOut(n: number): Promise<void> {
  const pending: Promise<void>[] = [];
  for (let i = 0; i < n; i++) {
    pending.push(executeChild(child, { workflowId: `c-${i}` }));
  }
  await Promise.all(pending);
}

export async function raceVar(): Promise<void> {
  const work = process();
  await Promise.race([work, sleep('1 min')]);
  await notify();
}

export async function startedThenRaced(): Promise<void> {
  const p1 = process();
  const p2 = notify();
  await Promise.race([p1, p2]);
}
