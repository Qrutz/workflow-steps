import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<any>({ startToCloseTimeout: "1m" });

async function handleA(x: string) {
  await acts.stepA(x);
  return { ok: true };
}
async function handleB(x: string) {
  await acts.stepB(x);
  return { ok: true };
}

async function dispatch(kind: string, x: string) {
  switch (kind) {
    case "a":
      return await handleA(x);
    case "b":
      return await handleB(x);
    default:
      return null;
  }
}

export async function wf(kind: string, x: string): Promise<void> {
  const outcome = await dispatch(kind, x);
  if (!outcome) {
    await acts.fallback(x);
  }
  await acts.finish(x);
}
