import { CancellationScope, proxyActivities } from "@temporalio/workflow";

const acts = proxyActivities<{
  check(item: string): Promise<"PAUSED" | "SKIP" | "RUN">;
  discard(item: string): Promise<void>;
  process(item: string): Promise<void>;
  requeue(item: string): Promise<void>;
  done(item: string): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function scopeReturn(item: string): Promise<void> {
  let paused = false;
  const scope = new CancellationScope({ cancellable: true });
  await scope.run(async () => {
    const state = await acts.check(item);
    if (state === "PAUSED") {
      paused = true;
      return;
    }
    if (state === "SKIP") {
      await acts.discard(item);
      return;
    }
    await acts.process(item);
  });
  if (paused) {
    await acts.requeue(item);
  }
  await acts.done(item);
}

async function handle(x: string): Promise<void> {
  if (x === "skip") {
    await acts.discard(x);
    return;
  }
  await acts.process(x);
}

export async function helperReturn(x: string): Promise<void> {
  await handle(x);
  await acts.done(x);
}
