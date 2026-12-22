// A subscription: a trial, then one charge per billing period until the customer
// cancels. The plan can be changed while it runs; a failed charge gets a grace period.

import * as wf from "@temporalio/workflow";
import type * as activities from "./activities";

const acts = wf.proxyActivities<typeof activities>({ startToCloseTimeout: "30 seconds" });
const { sendWelcomeEmail, sendCancellationEmail } = acts;

export const cancelSignal = wf.defineSignal("cancel");
export const changePlanUpdate = wf.defineUpdate<string, [string]>("changePlan");
export const paymentMethodUpdatedSignal = wf.defineSignal("paymentMethodUpdated");
export const planQuery = wf.defineQuery<string>("plan");
export const periodsQuery = wf.defineQuery<number>("periodsBilled");

export interface Subscription { customerId: string; plan: string; trial: string; period: string; maxPeriods: number }

export async function subscription(sub: Subscription): Promise<{ periods: number; reason: string }> {
  let plan = sub.plan;
  let cancelled = false;
  let paymentFixed = false;
  let periods = 0;

  wf.setHandler(cancelSignal, () => { cancelled = true; });
  wf.setHandler(paymentMethodUpdatedSignal, () => { paymentFixed = true; });
  wf.setHandler(planQuery, () => plan);
  wf.setHandler(periodsQuery, () => periods);
  wf.setHandler(changePlanUpdate, async (next: string) => {
    // The change is durable before the update returns.
    await acts.updatePlan(sub.customerId, next);
    plan = next;
    return plan;
  }, { validator: (next: string) => { if (!next) throw new Error("plan is required"); } });

  await sendWelcomeEmail(sub.customerId);

  // Free trial: ends early when the customer cancels
  const leftInTrial = await wf.condition(() => cancelled, sub.trial);
  if (leftInTrial) {
    await sendCancellationEmail(sub.customerId);
    return { periods, reason: "cancelled in trial" };
  }

  while (periods < sub.maxPeriods) {
    const charge = await acts.chargeCustomer.executeWithOptions({ summary: "Charge this period" }, [sub.customerId, plan]);
    if (!charge.ok) {
      await acts.sendPaymentFailedEmail(sub.customerId);
      paymentFixed = false;
      // Grace period for a new card
      const fixed = await wf.condition(() => paymentFixed || cancelled, "7 days");
      if (!fixed || cancelled) {
        await acts.revokeAccess(sub.customerId);
        return { periods, reason: "payment failed" };
      }
      continue;
    }
    periods++;

    // Wait out the period, or stop at a cancel, whichever comes first
    await Promise.race([
      wf.sleep(sub.period, { summary: "Billing period" }),
      wf.condition(() => cancelled),
    ]);
    if (cancelled) break;
    await acts.sendRenewalReminder(sub.customerId);
  }

  await wf.CancellationScope.nonCancellable(async () => {
    await sendCancellationEmail(sub.customerId);
    await acts.revokeAccess(sub.customerId);
  });
  return { periods, reason: cancelled ? "cancelled" : "term ended" };
}
