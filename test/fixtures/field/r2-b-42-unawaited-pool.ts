// A hand-written pool starts closures without await in a while loop.
import { proxyActivities } from "@temporalio/workflow";

const { fetchItem } = proxyActivities<{ fetchItem(id: string): Promise<string> }>({
  startToCloseTimeout: "1 minute",
});

function runPool<T>(tasks: Array<() => Promise<T>>, max: number): Promise<T[]> {
  const results: T[] = [];
  let next = 0;
  let active = 0;
  return new Promise((resolve) => {
    const launch = () => {
      while (active < max && next < tasks.length) {
        const index = next++;
        active++;
        const task = tasks[index];
        task()
          .then((v) => {
            results[index] = v;
          })
          .finally(() => {
            active--;
            if (active === 0 && next >= tasks.length) resolve(results);
            else launch();
          });
      }
    };
    launch();
  });
}

export async function fanOutWorkflow(ids: string[]): Promise<string[]> {
  const tasks = ids.map((id) => () => fetchItem(id));
  return await runPool(tasks, 4);
}
