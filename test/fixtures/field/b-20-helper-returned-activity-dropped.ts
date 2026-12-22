import { proxyActivities } from "@temporalio/workflow";

const acts = proxyActivities<{ finish(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

const pickAction = (name: string) => {
  const { [name]: action } = proxyActivities<Record<string, (x: string) => Promise<void>>>({
    startToCloseTimeout: "1 minute",
  });
  return action;
};

export async function runSteps(names: string[]): Promise<void> {
  const runOne = async (name: string) => {
    const action = pickAction(name);
    await action(name);
  };
  await Promise.all(names.map((n) => runOne(n)));
  await acts.finish();
}
