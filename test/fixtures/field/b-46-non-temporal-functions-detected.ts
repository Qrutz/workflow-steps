export async function action(intent: string): Promise<string | null> {
  if (intent === "login") {
    return "ok";
  }
  return null;
}

export async function* parseLines(reader: { read(): Promise<{ done: boolean; value: string }> }) {
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

export async function loader() {
  if (Math.random() > 2) return "a";
  return "b";
}
