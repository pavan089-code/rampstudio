"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import EventGallery from "./EventGallery";
import type { PublicEventGalleryMedia, ResolvedEventLifecycle } from "@/types/event";

const subscribeToSession = () => () => {};
const getServerSession = () => null;

export default function LiveEventGallery({ eventId, instagramUrl, lifecycle }: {
  eventId: string;
  instagramUrl: string;
  lifecycle: Pick<ResolvedEventLifecycle, "phase">;
}) {
  const key = `ramp:event:${eventId}:instagram:${instagramUrl}`;
  const completed = useSyncExternalStore(subscribeToSession, () => {
    try { return sessionStorage.getItem(key) === "1"; } catch { return false; }
  }, getServerSession);
  const [continued, setContinued] = useState(false);
  const [media, setMedia] = useState<PublicEventGalleryMedia[] | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [pages, setPages] = useState([""]);
  const cursor = pages.at(-1);
  const [nextCursor, setNextCursor] = useState("");
  const [partial, setPartial] = useState(false);
  const unlocked = !instagramUrl || completed === true || continued;

  useEffect(() => {
    if (!unlocked) return;
    const controller = new AbortController();
    let refreshing = false;
    async function refresh() {
      if (document.hidden || refreshing) return;
      refreshing = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const response = await fetch(`/api/events/${encodeURIComponent(eventId)}/gallery${suffix}`, { signal, cache: "no-store" });
        if (controller.signal.aborted) return;
        if (response.status === 404) {
          setMedia(null);
          setNextCursor("");
          setError("This gallery is currently unavailable.");
          return;
        }
        if (!response.ok) throw new Error("Gallery request failed");
        const photos = await response.json();
        if (controller.signal.aborted) return;
        setNextCursor(response.headers.get("X-Gallery-Next") || "");
        setPartial(response.headers.has("X-Gallery-Partial"));
        setMedia(photos);
        setError("");
      } catch {
        if (!controller.signal.aborted) {
          setMedia(null);
          setError("Couldn’t load the photos. Select Retry to load them again.");
        }
      } finally {
        refreshing = false;
      }
    }
    document.addEventListener("visibilitychange", refresh);
    void refresh();
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [eventId, unlocked, retry, cursor]);

  function changePage(next: string[]) {
    setPages(next);
    setMedia(null);
    setNextCursor("");
    setPartial(false);
    setError("");
    document.getElementById("gallery")?.scrollIntoView();
  }
  const navigation = unlocked && <nav aria-label="Gallery pages" className="flex items-center justify-center gap-5 py-5 text-sm">
    {pages.length > 1 && <button type="button" className="min-h-11 px-3" onClick={() => changePage(pages.slice(0, -1))}>Previous photos</button>}
    <span>Page {pages.length}</span>
    <button type="button" className="min-h-11 px-3" onClick={() => { changePage([""]); setRetry(value => value + 1); }}>Refresh photos</button>
    {nextCursor && <button type="button" className="min-h-11 px-3" onClick={() => changePage([...pages, nextCursor])}>Next photos</button>}
  </nav>;
  if (unlocked && media?.length) return <>
    <EventGallery media={media} lifecycle={lifecycle} />
    {partial && <p role="status" className="text-center text-sm text-white/70">Album updates are pending. Showing the available photos.</p>}
    {navigation}
  </>;

  return (
    <section id="gallery" aria-label="Event gallery" className="scroll-mt-24 border-t border-white/10 px-5 py-16 sm:px-8">
      <div className="mx-auto max-w-3xl space-y-5">
        <h2 className="font-serif text-3xl sm:text-4xl">{!unlocked && completed !== null ? "Find us on Instagram" : "Event gallery"}</h2>
        {!unlocked && completed !== null ? (
          <>
            <p className="text-white/70">Visit {new URL(instagramUrl).pathname.replaceAll("/", "").replace(/^/, "@")} on Instagram. You can continue to the gallery either way.</p>
            <div className="flex flex-wrap gap-3">
              <a href={instagramUrl} target="_blank" rel="noopener noreferrer" className="btn-primary inline-flex min-h-12 items-center">Visit Instagram</a>
              <button type="button" className="min-h-12 border border-white/30 px-5" onClick={() => {
                try { sessionStorage.setItem(key, "1"); } catch { /* The current page can still continue. */ }
                setContinued(true);
              }}>Continue to Gallery</button>
            </div>
          </>
        ) : error ? (
          <div className="space-y-3"><p role="status" className="text-white/70">{error}</p><button type="button" className="min-h-11 border border-white/30 px-4" onClick={() => setRetry((value) => value + 1)}>Retry</button></div>
        ) : (
          <p role="status" className="text-white/70">{media ? (partial ? "Album updates are pending. Check again shortly." : "No photos yet.") : "Loading gallery…"}</p>
        )}
        {navigation}
      </div>
    </section>
  );
}
