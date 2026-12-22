import { executeChild, proxyActivities } from "@temporalio/workflow";

const { listItems, cleanUp } = proxyActivities<{
  listItems(): Promise<string[]>;
  cleanUp(): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

async function waitForAll<T>(promises: Promise<T>[]): Promise<T[]> {
  return await Promise.all(promises);
}

export async function processItem(id: string): Promise<void> {
  await cleanUp();
}

export async function fanOut(): Promise<void> {
  const items = await listItems();
  await waitForAll(items.map((id) => executeChild(processItem, { args: [id] })));
  await cleanUp();
}
