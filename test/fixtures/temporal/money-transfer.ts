// A money transfer as a saga: withdraw, deposit, and put the money back when the
// deposit cannot be made. Large or risky transfers wait for a reviewer first.

import { proxyActivities, condition, defineSignal, defineQuery, setHandler, ApplicationFailure } from "@temporalio/workflow";
import type * as activities from "./activities";
import type { TransferDetails } from "./activities";
import { settle, describe, REVIEW_THRESHOLD, REVIEW_WINDOW } from "./shared";

const { withdraw, deposit, refund, checkFraud, notifySupport } = proxyActivities<typeof activities>({
  startToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 5, nonRetryableErrorTypes: ["InsufficientFunds", "AccountClosed"] },
});

export const reviewSignal = defineSignal<[{ approved: boolean; by: string }]>("review");
export const stateQuery = defineQuery<string>("state");

/** Move money between two accounts. Either both sides happen or neither does. */
export async function moneyTransfer(details: TransferDetails): Promise<string> {
  let state = "started";
  let review: { approved: boolean; by: string } | undefined;
  setHandler(stateQuery, () => state);
  setHandler(reviewSignal, (r) => { review = r; });

  const summary = describe(details);
  const fraud = await checkFraud(details);

  if (details.amount > REVIEW_THRESHOLD || fraud.risk === "high") {
    state = "in-review";
    await notifySupport(`Review needed: ${summary}`);
    const answered = await condition(() => review !== undefined, REVIEW_WINDOW);
    if (!answered) {
      state = "expired";
      throw ApplicationFailure.nonRetryable("No reviewer answered in time", "ReviewExpired");
    }
    if (!review!.approved) {
      state = "rejected";
      return "rejected";
    }
  }

  state = "withdrawing";
  await withdraw(details.from, details.amount, details.transferId);

  try {
    state = "depositing";
    await deposit(details.to, details.amount, details.transferId);
    await settle(details);
  } catch (err) {
    state = "refunding";
    // Put the money back
    await refund(details.from, details.amount, details.transferId);
    await notifySupport(`Transfer ${details.transferId} was refunded`);
    throw err;
  }

  state = "done";
  return "completed";
}
