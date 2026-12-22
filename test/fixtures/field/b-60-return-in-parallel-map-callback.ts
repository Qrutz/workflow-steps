import { proxyActivities } from "@temporalio/workflow";

const { fetchFast, fetchSlow, publish } = proxyActivities<{
  fetchFast(id: string): Promise<string>;
  fetchSlow(id: string): Promise<string>;
  publish(r: string[]): Promise<void>;
}>({ startToCloseTimeout: "1 minute" });

export async function collectAll(ids: string[]): Promise<void> {
  const results = await Promise.all(
    ids.map(async (id) => {
      if (id.startsWith("x")) {
        return await fetchFast(id);
      }
      return await fetchSlow(id);
    }),
  );
  await publish(results);
}
