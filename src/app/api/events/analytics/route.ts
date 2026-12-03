import { NextRequest, NextResponse } from "next/server";

import {
  isEventAnalyticsType,
  recordEventAnalytics,
} from "@/lib/events/analytics";
import { checkRateLimit, getRequestIp } from "@/lib/rate-limit";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 1024;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

async function readPayload(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return { payload: null };
  const buffer = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > buffer.length) {
        await reader.cancel();
        return { oversized: true };
      }
      buffer.set(value, length);
      length += value.length;
    }
    const payload: unknown = JSON.parse(new TextDecoder().decode(buffer.subarray(0, length)));
    return { payload };
  } catch {
    return { payload: null };
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: NextRequest) {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site" || fetchSite === "same-site") {
    return NextResponse.json({ accepted: false, error: "Forbidden." }, { status: 403 });
  }
  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ accepted: false, error: "Request too large." }, { status: 413 });
  }

  const ip = getRequestIp(request.headers);
  const limit = checkRateLimit({
    key: `event-analytics:${ip}`,
    limit: 60,
    windowMs: RATE_LIMIT_WINDOW_MS,
  });

  if (!limit.allowed) {
    return NextResponse.json({ accepted: false, error: "Too many requests." }, { status: 429 });
  }

  const { oversized, payload } = await readPayload(request);
  if (oversized) return NextResponse.json({ accepted: false, error: "Request too large." }, { status: 413 });
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return NextResponse.json({ accepted: false, error: "Invalid analytics event." }, { status: 400 });
  }
  try {
    const { eventId: submittedId, type } = payload as Record<string, unknown>;
    const eventId = typeof submittedId === "string" ? submittedId.trim() : "";

    if (!eventId || !isEventAnalyticsType(type) || type === "photo_download") {
      return NextResponse.json({ accepted: false, error: "Invalid analytics event." }, { status: 400 });
    }

    if (!await recordEventAnalytics(eventId, type)) {
      return NextResponse.json({ accepted: false, error: "Event not available." }, { status: 404 });
    }

    return NextResponse.json({ accepted: true });
  } catch {
    console.error("[api/events/analytics] Unable to record analytics event");
    return NextResponse.json({ accepted: false, error: "Unable to record analytics." }, { status: 500 });
  }
}
