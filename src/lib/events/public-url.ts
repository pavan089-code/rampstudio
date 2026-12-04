// Canonical production origin for permanent event links and redirects.
// Keep this independent of the request host and deployment environment.
export const EVENT_PUBLIC_ORIGIN = "https://rampstudio-p72p.vercel.app";

export function getPermanentEventUrl(eventId: string): string {
  return `${EVENT_PUBLIC_ORIGIN}/e/${encodeURIComponent(eventId)}`;
}
