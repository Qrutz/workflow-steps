import { CancellationScope, proxyActivities, sleep } from "@temporalio/workflow";

const { doWork, closeOut } = proxyActivities<{
  doWork(): Promise<boolean>;
  closeOut(): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function workWithWatchdog(): Promise<void> {
  const body = new CancellationScope();
  const watchdog = new CancellationScope();
  const monitor = watchdog.run(async () => {
    await sleep("1 hour");
    await closeOut();
    body.cancel();
  });
  try {
    await body.run(async () => {
      for (let i = 0; i < 10; i++) {
        const done = await doWork();
        if (done) return;
      }
    });
  } finally {
    watchdog.cancel();
    await monitor.catch(() => undefined);
  }
}
