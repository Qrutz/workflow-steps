import { condition, setHandler } from "@temporalio/workflow";
import { responseSignal } from "@acme/shared/signals";

export async function waitForResponse(): Promise<void> {
  let done = false;
  setHandler(responseSignal, () => {
    done = true;
  });
  await condition(() => done);
}
