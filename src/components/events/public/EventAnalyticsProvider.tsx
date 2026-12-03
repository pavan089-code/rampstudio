"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";

export type ClientEventAnalyticsType =
  | "page_view"
  | "qr_scan"
  | "gallery_open"
  | "livestream_open"
  | "map_click"
  | "share_click";

type EventAnalyticsContextValue = {
  track: (type: ClientEventAnalyticsType) => void;
};

const EventAnalyticsContext = createContext<EventAnalyticsContextValue>({
  track: () => undefined,
});

export function useEventAnalytics() {
  return useContext(EventAnalyticsContext);
}

export default function EventAnalyticsProvider({
  eventId,
  children,
}: {
  eventId: string;
  children: ReactNode;
}) {
  const recent = useRef(new Map<string, number>());
  const track = useCallback((type: ClientEventAnalyticsType) => {
    const key = `ramp:event:${eventId}:${type}`;
    const once = type === "qr_scan" || type === "page_view";
    const now = Date.now();
    const lastTracked = recent.current.get(key);
    if (lastTracked !== undefined && (once || now - lastTracked < 1500)) return;
    if (once) {
      try {
        if (sessionStorage.getItem(key)) return;
        sessionStorage.setItem(key, "1");
      } catch { /* The current page still deduplicates analytics. */ }
    }
    recent.current.set(key, now);
    const body = JSON.stringify({ eventId, type });

    try {
      if (navigator.sendBeacon) {
        const blob = new Blob([body], { type: "application/json" });
        if (navigator.sendBeacon("/api/events/analytics", blob)) return;
      }
    } catch {
      // Fall through to fetch; analytics must never affect the guest experience.
    }

    fetch("/api/events/analytics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => undefined);
  }, [eventId]);

  useEffect(() => {
    track("page_view");
  }, [track]);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("source") !== "qr") return;
    track("qr_scan");
  }, [track]);

  const value = useMemo(() => ({ track }), [track]);

  return (
    <EventAnalyticsContext.Provider value={value}>
      {children}
    </EventAnalyticsContext.Provider>
  );
}
