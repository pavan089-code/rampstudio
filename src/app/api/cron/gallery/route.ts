import { createHash, timingSafeEqual } from "node:crypto";
import { syncScheduledAlbums } from "@/lib/events/gallery-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  if (!secret || !timingSafeEqual(hash(request.headers.get("authorization") || ""), hash("Bearer " + secret))) {
    return new Response(null, { status: 401 });
  }
  try {
    await syncScheduledAlbums();
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}
