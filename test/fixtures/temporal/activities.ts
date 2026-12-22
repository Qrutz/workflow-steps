// Activity signatures for the fixtures. Only the types matter: the analyser never
// reads this file, it reads the workflows that call these through a proxy.

export interface TransferDetails { transferId: string; from: string; to: string; amount: number; currency: string }

export async function withdraw(account: string, amount: number, ref: string): Promise<string> { return `${account}:${amount}:${ref}`; }
export async function deposit(account: string, amount: number, ref: string): Promise<string> { return `${account}:${amount}:${ref}`; }
export async function refund(account: string, amount: number, ref: string): Promise<void> {}
export async function checkFraud(details: TransferDetails): Promise<{ risk: "low" | "high" }> { return { risk: "low" }; }
export async function recordLedgerEntry(details: TransferDetails, status: string): Promise<void> {}
export async function sendReceipt(account: string, ref: string): Promise<void> {}
export async function notifySupport(message: string): Promise<void> {}

export async function chargeCustomer(customerId: string, plan: string): Promise<{ ok: boolean }> { return { ok: true }; }
export async function sendWelcomeEmail(customerId: string): Promise<void> {}
export async function sendRenewalReminder(customerId: string): Promise<void> {}
export async function sendCancellationEmail(customerId: string): Promise<void> {}
export async function sendPaymentFailedEmail(customerId: string): Promise<void> {}
export async function updatePlan(customerId: string, plan: string): Promise<void> {}
export async function revokeAccess(customerId: string): Promise<void> {}

export async function listRegions(): Promise<string[]> { return []; }
export async function mergeReports(parts: string[]): Promise<string> { return parts.join(""); }
export async function publishReport(report: string): Promise<void> {}

export async function applyChange(cartId: string, change: unknown): Promise<void> {}
export async function saveSnapshot(cartId: string, items: unknown): Promise<void> {}
export async function checkoutCart(cartId: string): Promise<void> {}

export async function requestApproval(expenseId: string, approver: string): Promise<void> {}
export async function remindApprover(expenseId: string, approver: string): Promise<void> {}
export async function payExpense(expenseId: string): Promise<void> {}
export async function rejectExpense(expenseId: string, reason: string): Promise<void> {}
export async function escalateToFinance(expenseId: string): Promise<void> {}

export async function startExport(datasetId: string): Promise<string> { return "job"; }
export async function getExportStatus(jobId: string): Promise<"running" | "done" | "failed"> { return "done"; }
export async function downloadExport(jobId: string): Promise<string> { return "url"; }
export async function cancelExport(jobId: string): Promise<void> {}
export async function readFeatureFlag(name: string): Promise<boolean> { return false; }

export async function reserveStock(orderId: string): Promise<void> {}
export async function reserveStockV2(orderId: string, warehouse: string): Promise<void> {}
export async function pickWarehouse(orderId: string): Promise<string> { return "ams"; }
export async function shipOrder(orderId: string): Promise<void> {}
export async function emailTracking(orderId: string): Promise<void> {}
