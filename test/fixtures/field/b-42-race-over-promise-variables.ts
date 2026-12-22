import { condition, sleep } from "@temporalio/workflow";

let approved = false;

export async function waitWithTimeout(timeoutMs: number): Promise<boolean> {
  let timedOut = false;
  const timer = sleep(timeoutMs).then(() => {
    timedOut = true;
  });
  const signal = condition(() => approved);
  await Promise.race([timer, signal]);
  return !timedOut;
}
