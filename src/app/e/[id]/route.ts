import { NextResponse } from "next/server";
import { getPublicEventSlugById } from "@/lib/events/event-server-service";
import { isEventIdentifier } from "@/lib/events/gallery-policy";
import { EVENT_PUBLIC_ORIGIN } from "@/lib/events/public-url";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const headers = { "Cache-Control": "no-store" };
  const unavailable = () => new NextResponse("Event not found", { status: 404, headers });
  if (!isEventIdentifier(id)) return unavailable();
  let slug: string | null;
  try {
    slug = await getPublicEventSlugById(id);
  } catch {
    console.error("[events/qr] Event resolution failed");
    return new NextResponse("Event temporarily unavailable", { status: 503, headers });
  }
  if (!slug) return unavailable();
  // A temporary redirect ensures a later slug change is reflected by existing codes.
  const target = new URL(`/events/${encodeURIComponent(slug)}`, EVENT_PUBLIC_ORIGIN);
  if (new URL(request.url).searchParams.get("source") === "qr") {
    target.searchParams.set("source", "qr");
    target.hash = "gallery";
  }
  return NextResponse.redirect(target, { status: 307, headers });
}
