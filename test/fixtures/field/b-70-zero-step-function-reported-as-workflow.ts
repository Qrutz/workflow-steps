type Outcome = { status: "fulfilled" | "rejected"; value?: unknown };

export async function runWithHelper(run: () => Promise<Outcome>): Promise<unknown> {
  const outcome = await run();
  if (outcome.status !== "fulfilled") {
    return undefined;
  }
  return outcome.value;
}
