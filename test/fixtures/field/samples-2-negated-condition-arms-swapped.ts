import { condition, proxyActivities } from '@temporalio/workflow';

const { refund, ship } = proxyActivities<{ refund(): Promise<void>; ship(): Promise<void> }>({
  startToCloseTimeout: '1m',
});
let pickedUp = false;

export async function negatedIntoVariable(): Promise<void> {
  const late = !(await condition(() => pickedUp, '1 min'));
  if (late) {
    await refund();
    return;
  }
  await ship();
}
