import { proxyActivities } from '@temporalio/workflow';
const { greet } = proxyActivities({ startToCloseTimeout: '1 minute' });
export async function example(name) {
  return await greet(name);
}
