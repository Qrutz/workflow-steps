import { allHandlersFinished, condition, proxyActivities } from "@temporalio/workflow";
const acts = proxyActivities<any>({ startToCloseTimeout: "1m" });

export async function drainHandlers(): Promise<void> {
  await acts.work();
  await condition(allHandlersFinished);
}

let done = false;
const isDone = () => done;
export async function namedPredicate(): Promise<void> {
  await acts.work();
  await condition(isDone);
}
