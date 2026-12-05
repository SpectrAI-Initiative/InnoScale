const SLUG_PAIR = /^([a-z0-9][a-z0-9_.-]{0,190})\/([a-z0-9][a-z0-9_.-]{0,190})$/i;

export function parseSkillCommunityUrl(
  input: string,
): { owner: string; skillName: string } | null {
  let pair = input.trim();
  if (pair.includes("://")) {
    try {
      const url = new URL(pair);
      if (url.protocol !== "https:" || url.username || url.password || /%/.test(pair)) return null;
      pair = url.pathname.replace(/^\//, "").replace(/\/$/, "");
    } catch {
      return null;
    }
  }
  const match = SLUG_PAIR.exec(pair);
  return match ? { owner: match[1], skillName: match[2] } : null;
}
