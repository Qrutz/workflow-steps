import { proxyActivities } from "@temporalio/workflow";

const acts = proxyActivities<{ startShard(id: string): Promise<string>; finishShard(id: string, out: string): Promise<string> }>({
  startToCloseTimeout: "1 minute",
});

const steps = {
  discover: async (id: string) => await acts.finishShard(id, await acts.startShard(id)),
};

export async function shardWorkflow(id: string): Promise<string> {
  return steps.discover(id);
}
