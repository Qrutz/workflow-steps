import { executeChild, proxyActivities } from "@temporalio/workflow";

const { list } = proxyActivities<{ list(): Promise<string[]> }>({
  startToCloseTimeout: "1 minute",
});

export async function runRefreshService(id: string): Promise<void> {
  await list();
}

export async function refreshAll(active: { id: string } | null): Promise<void> {
  const ids = await list();
  for (const id of ids) {
    if (id === active?.id) continue;
    await executeChild(runRefreshService, { args: [id] });
  }
}
