/**
 * The one runtime helper. No dependencies, safe to import from workflow code (it does
 * not pull in the TypeScript compiler; import it from `workflow-steps/summary`).
 *
 * Temporal records a call's `summary` option in the event history. Giving every call
 * site its own summary is what makes the run overlay exact: the analyser reads the same
 * string as the node's label, and `overlay()` matches the event to that node.
 *
 *   const { charge } = proxyActivities<typeof activities>({ startToCloseTimeout: "1m" });
 *   await charge.executeWithOptions(withStepSummary("Charge the card"), [order]);
 *   await sleep("2 days", withStepSummary("Cooling-off period"));
 */
export function withStepSummary<T extends object = Record<never, never>>(summary: string, options?: T): T & { summary: string } {
  return { ...(options ?? ({} as T)), summary };
}
