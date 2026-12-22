import { proxyActivities } from '@temporalio/workflow';

const { download } = proxyActivities<{ download(url: string): Promise<void> }>({ startToCloseTimeout: '1m' });

export async function fetchIt(): Promise<void> {
  await download('https://example.com/file');
}
