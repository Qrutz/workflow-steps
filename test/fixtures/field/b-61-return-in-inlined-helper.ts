import { proxyActivities } from "@temporalio/workflow";

const { check, notify, retry, finish } = proxyActivities<{
  check(): Promise<{ ok: boolean; active: boolean }>;
  notify(): Promise<void>;
  retry(): Promise<void>;
  finish(): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

async function attempt(): Promise<string> {
  const r = await check();
  if (!r.active) {
    return "inactive";
  }
  if (r.ok) {
    await notify();
    return "done";
  }
  await retry();
  return "retried";
}

export async function review(): Promise<void> {
  const outcome = await attempt();
  if (outcome === "inactive") {
    return;
  }
  await finish();
}
