"use client";

import { useEffect, useState } from "react";
import { eventAdminRequest } from "@/lib/events/gallery-service";

type Connection = { albumKey: string; name: string; publicLinkAcknowledged: boolean; sync?: { status: string; lastSuccess: number | null; available: number; error: string; lastError: string; lastErrorAt: number | null }; connectionError?: string };

export default function SmugMugAlbum({ eventId }: { eventId: string }) {
  const path = encodeURIComponent(eventId) + "/smugmug";
  const [connection, setConnection] = useState<Connection | null>(null);
  const [key, setKey] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    eventAdminRequest<Connection>(path, "GET").then(result => {
      if (active) { setConnection(result); setKey(result.albumKey); setError(result.connectionError || ""); }
    }).catch(() => { if (active) setError("Could not read the album connection."); });
    return () => { active = false; };
  }, [path, retry]);

  async function save(disconnect: boolean) {
    setBusy(true);
    setError("");
    try {
      const result = await eventAdminRequest<Connection>(path, disconnect ? "DELETE" : "PUT", disconnect ? undefined : { albumKey: key.trim(), publicLinkAcknowledged: acknowledged });
      setAcknowledged(false);
      setConnection(result);
      setKey(result.albumKey);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the album connection.");
    } finally { setBusy(false); }
  }
  async function synchronize() {
    setBusy(true);
    try {
      const result = await eventAdminRequest<Connection>(path, "POST");
      setConnection(result);
      setError(result.connectionError || "");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not sync the album.");
    } finally { setBusy(false); }
  }
  return <div className="mb-6 grid gap-3 border border-white/10 p-4">
    <label className="grid gap-2 text-sm">SmugMug album key
      <input className="min-h-11 border border-white/20 bg-black/30 px-3" value={key} disabled={!connection || busy}
        onChange={e => { setKey(e.target.value); setAcknowledged(false); }} maxLength={64} />
    </label>
    <p aria-live="polite" className="text-sm text-white/65">{connection?.albumKey ? "Connected to " + (connection.name || connection.albumKey) :
      connection ? "Connect an album to show its photos alongside uploaded images." : "Loading album connection…"}</p>
    {connection && (!connection.publicLinkAcknowledged || key.trim() !== connection.albumKey) && <>
      {connection.albumKey && !connection.publicLinkAcknowledged && <p className="text-sm">Confirm public access to display this album.</p>}
      <p className="text-sm text-white/70">Even if this album is private on SmugMug, eligible photos appear on the published event page.
        Disabling the gallery or unpublishing the event stops access through the Ramp Studio gallery.</p>
      <label className="flex items-start gap-3 text-sm">
        <input type="checkbox" checked={acknowledged} disabled={busy} onChange={e => setAcknowledged(e.target.checked)} />
        I understand that anyone with the published event link can view these photos without signing in.
      </label>
    </>}
    {connection?.publicLinkAcknowledged && <div className="space-y-2 text-sm text-white/70" aria-live="polite">
      <p>{connection.sync?.status || "Waiting for first sync"} · {connection.sync?.available || 0} indexed photos</p>
      <p>{connection.sync?.lastSuccess ? "Last successful sync " + new Date(connection.sync.lastSuccess).toLocaleString() : "First sync pending"}</p>
      {connection.sync?.lastErrorAt && !connection.sync.error && <p>Previous sync error · {new Date(connection.sync.lastErrorAt).toLocaleString()} · {connection.sync.lastError}</p>}
      <button type="button" className="min-h-11 underline" disabled={busy} onClick={() => void synchronize()}>Sync now</button>
      <button type="button" className="ml-4 min-h-11 underline" disabled={busy} onClick={() => setRetry(value => value + 1)}>Refresh status</button>
    </div>}
    <div className="flex flex-wrap gap-4">
      <button type="button" className="btn-primary min-h-11" disabled={!connection || busy || !acknowledged || !key.trim() || (connection.publicLinkAcknowledged && key.trim() === connection.albumKey)}
        onClick={() => void save(false)}>{busy ? "Saving…" : "Connect album"}</button>
      {connection?.albumKey && <button type="button" className="min-h-11" disabled={busy} onClick={() => void save(true)}>Disconnect album</button>}
      {error && <button type="button" onClick={() => setRetry(retry + 1)}>Retry</button>}
    </div>
    {error && <p role="alert" className="text-sm text-red-200">{error}</p>}
  </div>;
}
