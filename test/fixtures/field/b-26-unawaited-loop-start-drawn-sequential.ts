import { proxyActivities } from "@temporalio/workflow";

const acts = proxyActivities<{ doItem(i: string): Promise<void>; finish(): Promise<void> }>({
  startToCloseTimeout: "1 minute",
});

export async function startAllThenWait(items: string[]): Promise<void> {
  let running = 0;
  let wake = () => {};
  const runOne = async (i: string) => {
    await acts.doItem(i);
  };
  for (const i of items) {
    running++;
    runOne(i).then(() => {
      running--;
      wake();
    });
  }
  while (running > 0) {
    await new Promise<void>((resolve) => {
      wake = resolve;
    });
  }
  await acts.finish();
}
