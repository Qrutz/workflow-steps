import { proxyActivities } from "@temporalio/workflow";

const { inspect, submit, cleanup } = proxyActivities<{
  inspect(): Promise<{ busy: boolean }>;
  submit(): Promise<void>;
  cleanup(): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function tickLoop(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    try {
      const o = await inspect();
      if (o.busy) continue;
      await submit();
    } finally {
      await cleanup();
    }
  }
}
