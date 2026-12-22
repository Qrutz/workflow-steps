import { proxyActivities } from "@temporalio/workflow";

type Acts = { grade(id: string): Promise<void>; finish(): Promise<void> };

const grading = (minutes: number) =>
  proxyActivities<Acts>({ startToCloseTimeout: `${minutes} minutes` });

const fixed = proxyActivities<Acts>({ startToCloseTimeout: "1 minute" });

export async function gradeViaFactory(id: string, minutes: number): Promise<void> {
  await grading(minutes).grade(id);
  await fixed.finish();
}

export async function gradeViaLocalProxy(id: string): Promise<void> {
  const local = proxyActivities<Acts>({ startToCloseTimeout: "1 minute" });
  await local.grade(id);
  await fixed.finish();
}
