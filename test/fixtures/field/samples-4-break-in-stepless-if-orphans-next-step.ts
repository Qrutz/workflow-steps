import { condition, proxyActivities } from '@temporalio/workflow';

const { finish } = proxyActivities<{ finish(): Promise<void> }>({ startToCloseTimeout: '1m' });
const inbox: string[] = [];

export async function drainThenFinish(): Promise<void> {
  while (true) {
    await condition(() => inbox.length > 0);
    if (inbox.shift() === 'conclude') {
      break;
    }
  }
  await finish();
}
