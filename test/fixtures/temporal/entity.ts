// A shopping cart as a long-lived entity: it sits on signals, applies them one at a
// time, and hands its state to a fresh execution before the history grows too long.

import { proxyActivities, condition, continueAsNew, defineSignal, defineQuery, setHandler, workflowInfo, allHandlersFinished } from "@temporalio/workflow";
import type * as activities from "./activities";

const { applyChange, saveSnapshot, checkoutCart } = proxyActivities<typeof activities>({ startToCloseTimeout: "20 seconds" });

export interface CartState { cartId: string; items: Record<string, number>; applied: number }
type Change = { sku: string; quantity: number };

export const changeSignal = defineSignal<[Change]>("change");
export const checkoutSignal = defineSignal("checkout");
export const itemsQuery = defineQuery<Record<string, number>>("items");

const IDLE_LIMIT = "30 days";
const MAX_CHANGES_PER_RUN = 500;

export async function cart(state: CartState): Promise<"checked-out" | "abandoned"> {
  const pending: Change[] = [];
  let checkout = false;

  setHandler(changeSignal, (change) => { pending.push(change); });
  setHandler(checkoutSignal, () => { checkout = true; });
  setHandler(itemsQuery, () => state.items);

  for (;;) {
    const woke = await condition(() => pending.length > 0 || checkout, IDLE_LIMIT);
    if (!woke) return "abandoned";

    while (pending.length > 0) {
      const change = pending.shift()!;
      await applyChange(state.cartId, change);
      state.items[change.sku] = change.quantity;
      state.applied++;
    }

    if (checkout) {
      await checkoutCart(state.cartId);
      return "checked-out";
    }

    if (state.applied >= MAX_CHANGES_PER_RUN || workflowInfo().continueAsNewSuggested) {
      await saveSnapshot(state.cartId, state.items);
      await condition(allHandlersFinished);
      await continueAsNew<typeof cart>({ ...state, applied: 0 });
    }
  }
}
