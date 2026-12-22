import { readFile } from "node:fs/promises";

export async function loadReport(path: string): Promise<string> {
  if (path === "") return "";
  return readFile(path, "utf8");
}
