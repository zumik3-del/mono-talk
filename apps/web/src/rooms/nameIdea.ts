const IDEA_SEPARATOR = "|";

export function pickNameIdea(
  ideas: string,
  random: () => number = Math.random,
): string {
  const pool = ideas
    .split(IDEA_SEPARATOR)
    .map((idea) => idea.trim())
    .filter((idea) => idea.length > 0);
  if (pool.length === 0) {
    return "";
  }
  const index = Math.floor(random() * pool.length);
  return pool[Math.min(Math.max(index, 0), pool.length - 1)] ?? "";
}
