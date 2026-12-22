import { proxyActivities } from '@temporalio/workflow';
const { charge } = proxyActivities<{ charge(): Promise<void> }>({ startToCloseTimeout: '1m' });
export async function order(): Promise<void> {
  await charge();
}
