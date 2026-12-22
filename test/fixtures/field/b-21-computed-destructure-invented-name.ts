import { proxyActivities } from "@temporalio/workflow";

export async function runOne(name: string): Promise<void> {
  const { [name]: act } = proxyActivities<Record<string, () => Promise<void>>>({
    startToCloseTimeout: "1 minute",
  });
  await act();
}
