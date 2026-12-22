import { isSupported } from "./b-27-reexport-helper";
import { isSupported as isSupportedDirect } from "@acme/models";

export async function pickProvider(a: string, b: string): Promise<string> {
  if (isSupported(a)) return a;
  return isSupported(b) ? b : "none";
}

export async function pickProviderDirect(a: string, b: string): Promise<string> {
  if (isSupportedDirect(a)) return a;
  return isSupportedDirect(b) ? b : "none";
}
