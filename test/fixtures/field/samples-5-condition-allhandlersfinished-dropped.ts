import * as wf from '@temporalio/workflow';
import { allHandlersFinished, condition, proxyActivities } from '@temporalio/workflow';

const { work } = proxyActivities<{ work(): Promise<void> }>({ startToCloseTimeout: '1m' });

export async function drain(): Promise<void> {
  await work();
  await condition(allHandlersFinished);
}

export async function onlyDrain(): Promise<void> {
  await condition(allHandlersFinished);
}

export async function onlyDrainNs(): Promise<void> {
  await wf.condition(wf.allHandlersFinished);
}
