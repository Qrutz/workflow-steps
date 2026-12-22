import {
  proxyActivities, condition, defineSignal, setHandler, ApplicationFailure,
} from "@temporalio/workflow";
import type * as activities from "../activities";
import type { Transfer } from "../activities";
import { settle } from "./settle";

const { checkFraud, notifySupport, fileComplianceReport, withdraw, deposit, refund } =
  proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });

type Review = { approved: boolean };
export const reviewSignal = defineSignal<[Review]>("review");

/** Move money between two accounts. Either both sides happen or neither does. */
export async function moneyTransfer(t: Transfer) {
  let review: Review | undefined;
  setHandler(reviewSignal, (r) => { review = r; });

  const fraud = await checkFraud(t);
  if (t.amount > 10_000 || fraud.risk === "high") {
    await notifySupport(`Review transfer ${t.id}`);
    const ok = await condition(() => !!review, "4 hours");
    if (!ok) throw ApplicationFailure.nonRetryable("No review");
    if (!review!.approved) return "rejected";
  }

  if (t.amount > 50_000) {
    await fileComplianceReport(t);
  }

  await withdraw(t.from, t.amount, t.id);
  try {
    await deposit(t.to, t.amount, t.id);
    await settle(t); // Book it and send receipts
  } catch (err) {
    // Put the money back
    await refund(t.from, t.amount, t.id);
    await notifySupport(`Refunded transfer ${t.id}`);
    throw err;
  }
  return "completed";
}
