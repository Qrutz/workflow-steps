// An expense waits for its approver. A reminder goes out after two days; after five
// more the expense goes to finance, who get the last word.

import { proxyActivities, condition, defineSignal, setHandler, Trigger, sleep } from "@temporalio/workflow";
import type * as activities from "./activities";

const { requestApproval, remindApprover, payExpense, rejectExpense, escalateToFinance } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });

type Decision = { verdict: "approve" | "reject" | "needs-receipt"; reason?: string };
export const decideSignal = defineSignal<[Decision]>("decide");
export const receiptUploadedSignal = defineSignal("receiptUploaded");

export interface Expense { id: string; approver: string; amount: number }

export async function expenseApproval(expense: Expense): Promise<string> {
  let decision: Decision | undefined;
  const receipt = new Trigger<void>();
  setHandler(decideSignal, (d) => { decision = d; });
  setHandler(receiptUploadedSignal, () => receipt.resolve());

  await requestApproval(expense.id, expense.approver);

  const firstAnswer = await condition(() => decision !== undefined, "2 days");
  if (!firstAnswer) {
    await remindApprover(expense.id, expense.approver);
    const secondAnswer = await condition(() => decision !== undefined, "5 days");
    if (!secondAnswer) {
      await escalateToFinance(expense.id);
      await condition(() => decision !== undefined);
    }
  }

  switch (decision!.verdict) {
    case "approve":
      await payExpense(expense.id);
      return "paid";
    case "needs-receipt": {
      // The approver wants the receipt before paying
      await Promise.race([receipt, sleep("14 days")]);
      await payExpense(expense.id);
      return "paid after receipt";
    }
    default:
      await rejectExpense(expense.id, decision!.reason ?? "no reason given");
      return "rejected";
  }
}
