import { condition, defineSignal, proxyActivities, setHandler } from "@temporalio/workflow";
const acts = proxyActivities<{ step(): Promise<{ waiting: boolean }> }>({ startToCloseTimeout: "1 minute" });

function createWake(name: string) {
  let revision = 0;
  setHandler(defineSignal(name), () => { revision++; });
  return {
    observe() {
      const seen = revision;
      return {
        async wait(timeout: number) {
          await condition(() => revision !== seen, timeout);
        },
      };
    },
  };
}

export async function wakeWorkflow(): Promise<void> {
  const wake = createWake("wakeTask");
  for (let i = 0; i < 10; i++) {
    const observed = wake.observe();
    const r = await acts.step();
    if (!r.waiting) return;
    await observed.wait(60_000);
  }
}
