import { proxyActivities } from "@temporalio/workflow";
interface Acts { scan(): Promise<void>; report(): Promise<void> }
function fastActs() { return proxyActivities<Acts>({ startToCloseTimeout: "1 minute" }); }
function slowActs() { return proxyActivities<Acts>({ startToCloseTimeout: "1 hour" }); }
const direct = proxyActivities<{ init(): Promise<void> }>({ startToCloseTimeout: "1 minute" });

export async function factoryWorkflow(testing: boolean): Promise<void> {
  const a = testing ? fastActs() : slowActs();
  await direct.init();
  await a.scan();
  const b = slowActs();
  await b.report();
}
