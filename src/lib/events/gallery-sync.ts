import "server-only";
import { randomUUID } from "node:crypto";
import { getAdminDb } from "@/lib/firebase-admin";
import { galleryOrderKey } from "./gallery-order";
import { absentFromAlbum, readAlbum, readAlbumPage, validSmugKey } from "./smugmug";

const minute = 60_000;
const checkInterval = 5 * minute;
const reconciliationInterval = 60 * minute;
const leaseDuration = minute;
const maxPages = 6;
const unitReserve = 10_000; // Adapter timeout (8s) plus time to checkpoint.
const pruneBatch = 8;

class IncompleteScan extends Error {}

type SyncState = {
  owner?: string; leaseUntil?: number; nextCheck?: number; retryAt?: number; failures?: number;
  page?: number; scan?: number; scanVersion?: string; version?: string;
  proofSchema?: number; expected?: number; validating?: boolean; verified?: boolean;
  pruning?: boolean; completedAt?: number; lastSuccess?: number; available?: number;
  error?: string; lastError?: string; lastErrorAt?: number; blocked?: boolean;
};

function albumVersion(album: Awaited<ReturnType<typeof readAlbum>>) {
  return typeof album.ImagesLastUpdated === "string" && Number.isFinite(Date.parse(album.ImagesLastUpdated))
    ? JSON.stringify([album.ImagesLastUpdated, album.LastUpdated, album.AllowDownloads === true]) : "";
}

export function albumIndex(key: string) {
  if (!validSmugKey(key)) throw new Error("Invalid album key");
  return getAdminDb().collection("smugAlbums").doc(key);
}

export function syncStatus(data: SyncState = {}) {
  const status = data.leaseUntil > Date.now() ? "Syncing" : data.error ? "Retry scheduled"
    : (data.page || data.validating || data.pruning) ? "Continuing next run" : data.lastSuccess ? (Date.now() - data.lastSuccess > 3 * checkInterval ? "Update overdue" : "Up to date") : "Waiting for first sync";
  return { status, lastSuccess: data.lastSuccess || null, available: data.blocked ? 0 : data.available || 0, error: data.error || "",
    lastError: data.lastError || "", lastErrorAt: data.lastErrorAt || null };
}

export async function syncEventAlbum(eventId: string, manual = false, deadline = Date.now() + 35_000) {
  const hasTime = () => Date.now() + unitReserve < deadline;
  if (!hasTime()) return;
  const db = getAdminDb();
  const event = db.collection("events").doc(eventId);
  const connection = event.collection("integrations").doc("smugmug");
  const quota = db.doc("_internal/smugQuota");
  const owner = randomUUID();
  const job = await db.runTransaction(async tx => {
    const [parent, link, limit] = await tx.getAll(event, connection, quota);
    const key = link.get("albumKey");
    if (!validSmugKey(key) || link.get("publicLinkAcknowledged") !== true || parent.get("smugmugConnected") !== true ||
        parent.get("sections.gallery") !== true || parent.get("deletingGallery") === true) return null;
    const ref = albumIndex(key);
    const state: SyncState = (await tx.get(ref)).data() || {};
    const now = Date.now();
    if (state.leaseUntil > now || state.retryAt > now || limit.get("retryAt") > now || (!manual && state.nextCheck > now)) return null;
    if (!hasTime()) return null;
    tx.set(ref, { owner, leaseUntil: now + leaseDuration }, { merge: true });
    return { ref, state, key };
  }, { maxAttempts: 1 });
  if (!job) return;
  const { ref, state, key } = job;
  const photos = ref.collection("photos");
  // Fence every page and publication against expired workers, including after provider I/O.
  async function commit(patch: SyncState, write?: (tx: FirebaseFirestore.Transaction) => void, quotaUntil?: number) {
    return db.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (Date.now() >= deadline || current.get("owner") !== owner || current.get("leaseUntil") <= Date.now()) return false;
      if (quotaUntil) {
        const previous = (await tx.get(quota)).get("retryAt") || 0;
        tx.set(quota, { retryAt: Math.max(previous, quotaUntil) });
      }
      if (Date.now() >= deadline || current.get("leaseUntil") <= Date.now()) return false;
      write?.(tx);
      tx.update(ref, patch);
      return true;
    }, { maxAttempts: 1 });
  }
  try {
    if (!hasTime()) return;
    const album = await readAlbum(key, true);
    const version = albumVersion(album);
    const now = Date.now();
    const resume = Boolean(state.page || state.validating || state.pruning);
    if (resume && (state.proofSchema !== 1 || state.scanVersion !== version)) {
      throw new IncompleteScan("Album or scan format changed.");
    }
    if (!manual && !resume && !state.error && !state.blocked && state.proofSchema === 1 && state.verified &&
        version && state.version === version && now - state.completedAt < reconciliationInterval) {
      await commit({ owner: "", leaseUntil: 0, lastSuccess: now, nextCheck: now + checkInterval });
      return;
    }
    const scan = resume ? state.scan : Math.max(now, (state.scan || 0) + 1);
    let start = state.page || 1;
    let expected = resume ? state.expected : undefined;
    let validating = state.validating === true;
    let pruning = state.pruning === true;
    const checkpoint = () => ({ leaseUntil: Date.now() + leaseDuration });
    for (let batch = 0; batch < maxPages && hasTime(); batch++) {
      if (!validating && !pruning) {
        const result = await readAlbumPage(album, start);
        const ids = [...result.photos.map(p => p.sourceId), ...result.unavailable];
        const end = start - 1 + ids.length;
        if (!Number.isSafeInteger(result.total) || (expected !== undefined && expected !== result.total) ||
            new Set(ids).size !== ids.length || end > result.total || (!ids.length && result.total !== 0) ||
            result.next !== (end < result.total ? end + 1 : 0)) throw new IncompleteScan("Page identities, total or offset changed.");
        expected = result.total;
        validating = !result.next;
        if (!await commit({ ...checkpoint(), proofSchema: 1, verified: false, scan, scanVersion: version,
          page: result.next, expected, validating, pruning: false, retryAt: 0, error: "" }, tx => {
          for (const photo of result.photos) {
            tx.set(photos.doc(photo.sourceId), { ...photo, galleryKey: galleryOrderKey(photo.uploadedMs, "sm." + photo.sourceId),
              scan, provider: "smugmug", visible: true, syncedAt: now });
          }
          for (const id of result.unavailable) {
            tx.set(photos.doc(id), { sourceId: id, scan, visible: false, galleryKey: galleryOrderKey(0, "sm." + id) });
          }
        })) return;
        if (result.next) { start = result.next; continue; }
      }
      if (validating) {
        if (!hasTime()) break;
        const distinct = (await photos.where("scan", "==", scan).count().get()).data().count;
        if (!version || distinct !== expected) throw new IncompleteScan("Missing album version or distinct identity count mismatch.");
        if (!await commit({ ...checkpoint(), validating: false, pruning: true })) return;
        validating = false;
        pruning = true;
      }
      if (!hasTime()) break;
      const missing = await photos.where("scan", "<", scan).limit(pruneBatch).get();
      if (missing.size) {
        if (!hasTime()) break;
        const absent = await Promise.all(missing.docs.map(doc => absentFromAlbum(key, doc.id)));
        if (absent.includes(false)) throw new IncompleteScan("An unseen photo still belongs to the album.");
      }
      if (!hasTime()) break;
      if (albumVersion(await readAlbum(key, true)) !== version) throw new IncompleteScan("Album changed before pruning.");
      if (missing.size) {
        if (!await commit(checkpoint(), tx => missing.docs.forEach(doc => tx.delete(doc.ref)))) return;
        continue;
      }
      if (!hasTime()) break;
      const count = await photos.where("visible", "==", true).count().get();
      const finished = Date.now();
      await commit({ owner: "", leaseUntil: 0, version, verified: true, validating: false, page: 0, pruning: false,
        available: count.data().count, blocked: false, completedAt: finished, lastSuccess: finished,
        nextCheck: finished + checkInterval, failures: 0, retryAt: 0, error: "" });
      return;
    }
    await commit({ owner: "", leaseUntil: 0, nextCheck: 0 });
  } catch (error) {
    const { code, retryAt } = error as { code?: number; retryAt?: number };
    const failures = Math.min(8, (state.failures || 0) + 1);
    const retry = Math.max(Date.now() + Math.min(30, 2 ** (failures - 1)) * minute, retryAt || 0);
    const denied = [401, 403, 404].includes(Number(code));
    const incomplete = error instanceof IncompleteScan || code === 400;
    const message = incomplete ? "Incomplete album traversal. " + (error instanceof IncompleteScan ? error.message : "Unverified page.") + " Discovery will restart." : denied ? "Check the studio authorization and album access." : code === 429
      ? "SmugMug requested a pause. Sync will retry automatically." : "Album sync was interrupted. Sync will retry automatically.";
    await commit({ owner: "", leaseUntil: 0, failures, retryAt: retry, nextCheck: retry,
      ...((denied || incomplete) ? { verified: false, version: "", page: 0, validating: false, pruning: false } : {}),
      ...(denied ? { blocked: true } : {}),
      error: message, lastError: message, lastErrorAt: Date.now(),
    }, undefined, code === 429 ? retry : undefined);
  }
}

// Rotate through connected events by document ID so a busy first album cannot starve later events.
export async function syncScheduledAlbums(runAlbum = syncEventAlbum) {
  const db = getAdminDb();
  const deadline = Date.now() + 40_000;
  const cursor = db.doc("_internal/smugSchedule");
  const owner = randomUUID();
  const claim = await db.runTransaction(async tx => {
    const snapshot = await tx.get(cursor);
    if (snapshot.get("leaseUntil") > Date.now() || Date.now() + unitReserve >= deadline) return null;
    tx.set(cursor, { owner, leaseUntil: deadline }, { merge: true });
    return { after: snapshot.get("after"), retry: snapshot.get("retry") };
  });
  if (!claim) return;
  async function checkpoint(patch: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>) {
    return db.runTransaction(async tx => {
      const current = await tx.get(cursor);
      if (current.get("owner") !== owner || current.get("leaseUntil") <= Date.now()) return false;
      tx.update(cursor, patch);
      return true;
    });
  }
  let query = db.collection("events").where("smugmugConnected", "==", true).orderBy("__name__").limit(12);
  if (claim.after) query = query.startAfter(claim.after);
  try {
    const candidates = await query.get();
    let failed = false;
    for (const event of candidates.docs) {
      if (Date.now() + unitReserve >= deadline) break;
      try {
        if (event.get("sections.gallery") === true && !event.get("deletingGallery")) await runAlbum(event.id, false, deadline);
      } catch {
        // Give the failed turn the next invocation. After two failures, revisit
        // it on the next sweep so a broken album cannot block every later one.
        if (claim.retry !== event.id) {
          await checkpoint({ retry: event.id });
          throw new Error("Scheduled gallery check incomplete");
        }
        failed = true;
      }
      const endOfSweep = candidates.size < 12 && event.id === candidates.docs.at(-1)?.id;
      if (!await checkpoint({ after: endOfSweep ? "" : event.id, retry: "" })) return;
    }
    if (candidates.empty) await checkpoint({ after: "", retry: "" });
    if (failed) throw new Error("Scheduled gallery check incomplete");
  } finally {
    await checkpoint({ owner: "", leaseUntil: 0 });
  }
}
