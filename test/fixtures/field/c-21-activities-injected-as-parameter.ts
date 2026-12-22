import { executeChild, proxyActivities } from "@temporalio/workflow";
interface LoopActivities { callLLM(): Promise<{ done: boolean; delegate: boolean }>; saveMessage(): Promise<void> }
const { callLLM, saveMessage } = proxyActivities<LoopActivities>({ startToCloseTimeout: "1 minute" });

async function agentLoop(acts: LoopActivities): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const r = await acts.callLLM();
    await acts.saveMessage();
    if (r.delegate) {
      await executeChild("subagentWorkflow", { args: [] });
    }
    if (r.done) break;
  }
}

export async function agentWorkflow(): Promise<void> {
  await agentLoop({ callLLM, saveMessage });
}
