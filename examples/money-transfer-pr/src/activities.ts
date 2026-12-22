// The activities the workflow calls. workflow-steps never reads this file: it reads
// the workflow code that calls these through proxyActivities. Only the types matter here.

export interface Transfer { id: string; from: string; to: string; amount: number }

export async function checkFraud(t: Transfer): Promise<{ risk: "low" | "high" }> { return { risk: "low" }; }
export async function notifySupport(message: string): Promise<void> {}
export async function fileComplianceReport(t: Transfer): Promise<void> {}
export async function withdraw(account: string, amount: number, ref: string): Promise<void> {}
export async function deposit(account: string, amount: number, ref: string): Promise<void> {}
export async function refund(account: string, amount: number, ref: string): Promise<void> {}
export async function recordLedgerEntry(t: Transfer): Promise<void> {}
export async function sendReceipt(account: string, ref: string): Promise<void> {}
