import { proxyActivities } from "@temporalio/workflow";

const { readPresence, notify } = proxyActivities<{
  readPresence(person: string): Promise<{ away: boolean }>;
  notify(msg: string): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

const PEOPLE = ["a", "b"];

export async function everyoneAway(): Promise<boolean> {
  const states = await Promise.all(PEOPLE.map((p) => readPresence(p)));
  return states.every((s) => s.away);
}

export async function onLeave(): Promise<void> {
  if (!(await everyoneAway())) {
    return;
  }
  await notify("Goodbye");
}
