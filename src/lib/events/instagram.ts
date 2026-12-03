export function getInstagramProfileUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value.trim());
    const profile = url.pathname.match(/^\/([A-Za-z0-9._]{1,30})\/?$/)?.[1];
    if (url.protocol !== "https:" || !["instagram.com", "www.instagram.com"].includes(url.host)
      || url.username || url.password || !profile || /^(accounts|explore|reels?|p|stories|direct)$/i.test(profile)) return "";
    return `https://www.instagram.com/${profile}/`;
  } catch {
    return "";
  }
}
