export async function cachedLookup(key: string, cache: Map<string, string>): Promise<string | undefined> {
  const hit = cache.get(key);
  if (hit) {
    return hit;
  }
  return undefined;
}
