import { proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<any>({ startToCloseTimeout: "1m" });

/*
 * openWindow runs only when there is no window to resume (??).
 * sendNotice runs only when notify is set (&&).
 */
export async function resumeOrOpen(input: { window?: string; notify?: boolean }): Promise<void> {
  const window = input.window ?? (await acts.openWindow());

  input.notify && (await acts.sendNotice(window));

  await acts.scan(window);
}
