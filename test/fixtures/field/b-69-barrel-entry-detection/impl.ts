import { proxyActivities } from "@temporalio/workflow";
const { work } = proxyActivities<{ work(): Promise<void> }>({ startToCloseTimeout: "1 minute" });
export async function orderWorkflow(): Promise<void> { await work(); }
export async function prepare(): Promise<void> { await work(); }
export async function apply(): Promise<void> { await work(); }
export async function cleanup(): Promise<void> { await work(); }
export async function refund(): Promise<void> { await work(); }
