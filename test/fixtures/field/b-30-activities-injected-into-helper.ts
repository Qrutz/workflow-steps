import { executeChild, proxyActivities } from "@temporalio/workflow";

type Records = { start(id: string): Promise<number>; finish(id: string): Promise<void> };

const records = proxyActivities<Records>({ startToCloseTimeout: "1 minute" });

async function runAll(
  id: string,
  recs: Records,
  solve: (index: number) => Promise<void>,
): Promise<void> {
  const total = await recs.start(id);
  for (let i = 0; i < total; i++) {
    await solve(i);
  }
  await recs.finish(id);
}

export async function childWorkflow(index: number): Promise<void> {
  await records.finish(String(index));
}

export async function parentWorkflow(id: string): Promise<void> {
  await runAll(id, records, async (index) => {
    await executeChild(childWorkflow, { args: [index] });
  });
}
