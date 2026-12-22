import { proxyActivities } from '@temporalio/workflow';

const { createAccount, addAddress, addClient, clearPostalAddresses, removeClient } = proxyActivities<{
  createAccount(): Promise<void>;
  addAddress(): Promise<void>;
  addClient(): Promise<void>;
  clearPostalAddresses(): Promise<void>;
  removeClient(): Promise<void>;
}>({ startToCloseTimeout: '1m' });

type Compensation = { fn: () => Promise<void> };

export async function openAccount(): Promise<void> {
  const compensations: Compensation[] = [];
  await createAccount();
  try {
    await addAddress();
    compensations.unshift({ fn: () => clearPostalAddresses() });
    await addClient();
    compensations.unshift({ fn: () => removeClient() });
  } catch (err) {
    await compensate(compensations);
    throw err;
  }
}

async function compensate(compensations: Compensation[]) {
  for (const comp of compensations) {
    try {
      await comp.fn();
    } catch {
      // swallow
    }
  }
}
