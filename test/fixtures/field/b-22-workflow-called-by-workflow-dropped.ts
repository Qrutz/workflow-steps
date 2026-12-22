import { proxyActivities } from "@temporalio/workflow";

const acts = proxyActivities<{ update(id: string): Promise<void>; listIds(): Promise<string> }>({
  startToCloseTimeout: "1 minute",
});

export const updateOne = async (id: string): Promise<void> => {
  await acts.update(id);
};

export const updateAll = async (): Promise<void> => {
  await updateOne(await acts.listIds());
};
