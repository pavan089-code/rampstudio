const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { compileFunction } = require("node:vm");
const ts = require("typescript");

// Exercise the real worker, transactions, rules and HTTP gallery while substituting only the remote API.
module.exports = async function checkAlbumSync(t, { db, event, id, request, galleryUrl, login, manager, guest }) {
  const key = "syncFixture";
  const connection = db.doc(event + "/integrations/smugmug");
  const album = db.doc("smugAlbums/" + key);
  const quota = db.doc("_internal/smugQuota");
  const rows = Array.from({ length: 305 }, (_, n) => ({
    sourceId: "p" + String(n).padStart(4, "0"), width: 640, height: 480, caption: "", altText: "", downloadEnabled: true,
  }));
  const starts = [];
  let version = "one", failure, failAtStart, onRead, beforeAbsence, repeatTail = false, substitute = false, probes = 0;
  const versions = new Map();
  const provider = {
    validSmugKey: value => typeof value === "string" && /^[a-zA-Z0-9]+$/.test(value),
    async readAlbum() {
      probes++;
      if (onRead) await onRead();
      if (failure) throw failure;
      if (!versions.has(version)) versions.set(version, new Date(Date.UTC(2025, 0, 1) + versions.size * 1000).toISOString());
      return { AlbumKey: key, ImagesLastUpdated: version ? versions.get(version) : undefined, LastUpdated: "2025-01-01T00:00:00Z", AllowDownloads: true };
    },
    async absentFromAlbum(_key, image) {
      if (beforeAbsence) await beforeAbsence();
      return !rows.some(row => row.sourceId === image);
    },
    async readAlbumPage(_album, start) {
      starts.push(start);
      if (start === failAtStart) throw new Error("page unavailable");
      const photos = repeatTail && start === 301 ? rows.slice(0, rows.length - 300) : rows.slice(start - 1, start + 49);
      if (substitute && start === 301) photos[0] = { ...photos[0], sourceId: "temporary" };
      return { photos, unavailable: [], total: rows.length, next: start + photos.length <= rows.length ? start + photos.length : 0 };
    },
  };
  const source = readFileSync(resolve(__dirname, "../../src/lib/events/gallery-sync.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
  const worker = {};
  const imports = { "server-only": {}, "node:crypto": require("node:crypto"), "@/lib/firebase-admin": { getAdminDb: () => db }, "./smugmug": provider };
  const ordering = {};
  compileFunction(ts.transpileModule(readFileSync(resolve(__dirname, "../../src/lib/events/gallery-order.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, ["exports"])(ordering);
  imports["./gallery-order"] = ordering;
  compileFunction(outputText, ["exports", "require"])(worker, name => { assert.ok(name in imports); return imports[name]; });
  await db.doc(event).update({ smugmugConnected: true });
  await connection.set({ albumKey: key, publicLinkAcknowledged: true });
  const second = db.collection("events").doc(id + "-second");
  try {
    await t.test("cron authorization and an authenticated Builder sync use the same protected backend", async () => {
      assert.equal((await request("/api/cron/gallery")).status, 401);
      const headers = { authorization: "Bearer local-emulator-cron" };
      assert.equal((await request("/api/cron/gallery", { headers })).status, 204);
      assert.match((await album.get()).get("error"), /retry automatically/);
      await album.delete();
      const session = await login(manager);
      const cookie = session.headers.get("set-cookie").split(";")[0];
      const path = "/api/admin/events/" + id + "/smugmug";
      assert.equal((await request(path, { method: "POST" })).status, 401);
      const response = await request(path, { method: "POST", headers: { cookie } });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).sync.status, "Retry scheduled");
      await album.delete();
    });
    const schedule = db.doc("_internal/smugSchedule");
    await second.set({ smugmugConnected: true, sections: { gallery: true } });
    const run = callback => worker.syncScheduledAlbums(callback);
    await t.test("overlapping invocations starting at the same cursor dispatch only once", async () => {
      const entered = Promise.withResolvers(), gate = Promise.withResolvers();
      const visited = [];
      const first = run(async eventId => { visited.push(eventId); entered.resolve(); await gate.promise; });
      await entered.promise;
      try {
        await run(async eventId => visited.push(eventId));
        assert.deepEqual(visited, [id]);
      } finally { gate.resolve(); await first; }
      assert.deepEqual(visited, [id, second.id]);
    });
    await t.test("expired scheduler cannot advance its cursor during processing", async () => {
      await schedule.set({ after: "" });
      const visited = [];
      await run(async eventId => {
        visited.push(eventId);
        await schedule.update({ leaseUntil: Date.now() - 1 });
      });
      assert.deepEqual(visited, [id]);
      assert.equal((await schedule.get()).get("after"), "");
    });
    await t.test("late scheduler completion preserves a newer invocation's checkpoint", async () => {
      const entered = Promise.withResolvers(), gate = Promise.withResolvers();
      const old = run(async () => { entered.resolve(); await gate.promise; });
      await entered.promise;
      try {
        await schedule.update({ leaseUntil: 0 });
        await assert.rejects(run(async eventId => {
          if (eventId === second.id) throw new Error("worker unavailable");
        }), /incomplete/);
      } finally { gate.resolve(); await old; }
      const state = (await schedule.get()).data();
      assert.equal(state.after, id);
      assert.equal(state.retry, second.id);
    });
    await t.test("failed turns retry and a persistently failing album cannot starve its successor", async () => {
      await schedule.set({ after: "" });
      const visited = [];
      async function failFirst(eventId) {
        visited.push(eventId);
        if (eventId === id) throw new Error("worker unavailable");
      }
      await assert.rejects(run(failFirst), /incomplete/);
      assert.equal((await schedule.get()).get("after"), "");
      await assert.rejects(run(failFirst), /incomplete/);
      await run(async eventId => visited.push(eventId));
      assert.deepEqual(visited, [id, id, second.id, id, second.id]);
    });
    await t.test("interruption resumes at the last committed event after lease expiry", async () => {
      await run(async eventId => {
        if (eventId === second.id) {
          assert.equal((await schedule.get()).get("after"), id);
          // Lose the process's ability to checkpoint or release its lease.
          await schedule.update({ leaseUntil: 0 });
        }
      });
      const visited = [];
      await run(async eventId => visited.push(eventId));
      assert.deepEqual(visited, [second.id]);
      assert.equal((await schedule.get()).get("after"), "");
    });
    await second.delete();
    await t.test("duplicate workers share one lease and large scans resume their persisted offset", async () => {
      let entered, release;
      const waiting = new Promise(resolve => { entered = resolve; });
      const gate = new Promise(resolve => { release = resolve; });
      onRead = async () => { entered(); await gate; };
      await second.set({ smugmugConnected: true, sections: { gallery: true } });
      await second.collection("integrations").doc("smugmug").set({ albumKey: key, publicLinkAcknowledged: true });
      const first = worker.syncEventAlbum(id);
      await waiting;
      try { await worker.syncEventAlbum(second.id, true); assert.equal(probes, 1); } finally { release(); }
      await first;
      onRead = null;
      assert.deepEqual(starts, [1, 51, 101, 151, 201, 251]);
      assert.equal((await album.get()).get("page"), 301);
      await worker.syncScheduledAlbums();
      assert.equal(starts.at(-1), 301);
      const state = (await album.get()).data();
      assert.equal(state.available, 305);
      assert.ok(state.lastSuccess);
      assert.equal(state.page, 0);
    });
    await t.test("guests page through indexed photos alongside uploads while SmugMug is offline", async () => {
      const ids = [];
      let cursor = "";
      for (let page = 0; page < 20; page++) {
        const response = await request(galleryUrl + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
        assert.equal(response.status, 200);
        const photos = await response.json();
        assert.ok(photos.length <= 50);
        for (const photo of photos) {
          assert.equal(photo.downloadUrl.startsWith(galleryUrl + "/"), true);
          ids.push(photo.id);
        }
        cursor = response.headers.get("X-Gallery-Next");
        if (!cursor) break;
      }
      assert.equal(ids.length, 306);
      assert.equal(new Set(ids).size, 306);
      assert.ok(ids.includes("visible"));
      await assert.rejects(require("firebase/firestore").getDocFromServer(guest.doc(album.path + "/photos/p0001")), { code: "permission-denied" });
    });
    await t.test("a failed page resumes without premature removal or duplicate discovery", async () => {
      const calls = starts.length;
      version = "new metadata";
      failAtStart = 51;
      await worker.syncEventAlbum(id, true);
      assert.deepEqual(starts.slice(calls), [1, 51]);
      const state = (await album.get()).data();
      assert.equal(state.page, 51);
      assert.ok(state.retryAt > Date.now());
      assert.equal(state.available, 305);
      failAtStart = undefined;
      await album.update({ retryAt: 0 });
      await worker.syncEventAlbum(id, true);
      assert.equal(starts[calls + 2], 51);
      assert.equal((await album.collection("photos").get()).size, 305);
    });
    await t.test("a worker that loses its lease cannot publish or advance the new owner's cursor", async () => {
      let once = true;
      onRead = async () => {
        if (once) {
          once = false;
          await album.update({ owner: "replacement", leaseUntil: Date.now() + 60000 });
        }
      };
      const scan = (await album.get()).get("scan");
      await worker.syncEventAlbum(id, true);
      const state = (await album.get()).data();
      assert.equal(state.owner, "replacement");
      assert.equal(state.scan, scan);
      await album.update({ owner: "", leaseUntil: 0 });
      onRead = null;
    });
    const photos = album.collection("photos");
    const turn = () => worker.syncEventAlbum(id, true);
    async function finish() {
      for (let i = 0; i < 20; i++) {
        await turn();
        const state = (await album.get()).data();
        assert.equal(state.error, "");
        if (state.verified && !state.pruning && !state.page && !state.validating) return;
      }
      assert.fail("scan did not finish");
    }
    async function incomplete(previousSuccess) {
      const state = (await album.get()).data();
      assert.match(state.error, /Incomplete/);
      assert.equal(state.lastSuccess, previousSuccess);
      assert.equal(state.verified, false);
      assert.equal(state.pruning, false);
      assert.equal(state.page, 0);
      await album.update({ retryAt: 0 });
    }

    await t.test("an exhausted turn cannot claim a lease or start provider work", async () => {
      const before = (await album.get()).data();
      const calls = starts.length + probes;
      await worker.syncEventAlbum(id, true, Date.now() + 1000);
      assert.deepEqual((await album.get()).data(), before);
      assert.equal(starts.length + probes, calls);
    });
    await t.test("A: deletion before the saved offset preserves skipped members and recovers", async () => {
      const previous = (await album.get()).get("lastSuccess");
      await turn();
      assert.equal((await album.get()).get("page"), 301);
      const removed = rows.shift();
      await turn();
      await incomplete(previous);
      assert.equal((await photos.doc("p0300").get()).exists, true);
      assert.equal((await photos.doc(removed.sourceId).get()).exists, true);
      await finish();
      assert.equal((await photos.doc(removed.sourceId).get()).exists, false);
      assert.equal((await photos.doc("p0300").get()).exists, true);
    });
    await t.test("B: a repeated final page cannot complete or prune a 304-photo scan", async () => {
      const previous = (await album.get()).get("lastSuccess");
      repeatTail = true;
      await turn(); await turn();
      await incomplete(previous);
      assert.equal((await photos.get()).size, 304);
      repeatTail = false;
    });
    await t.test("a matching total and distinct count cannot delete a still-present album member", async () => {
      const previous = (await album.get()).get("lastSuccess");
      substitute = true;
      await turn(); await turn();
      await incomplete(previous);
      assert.equal((await photos.doc(rows[300].sourceId).get()).exists, true);
      substitute = false;
      await finish();
      assert.equal((await photos.doc("temporary").get()).exists, false);
    });
    await t.test("C: missing version preserves the index across mutation and an unversioned full traversal", async () => {
      const previous = (await album.get()).get("lastSuccess");
      version = "";
      await turn();
      rows.reverse();
      await turn();
      await incomplete(previous);
      await turn(); await turn();
      await incomplete(previous);
      assert.equal((await photos.get()).size, 304);
      version = "restored"; await finish();
    });
    await t.test("D: a version change invalidates resumed pruning", async () => {
      const removed = rows.splice(0, 65);
      version = "before pruning";
      const previous = (await album.get()).get("lastSuccess");
      await turn();
      assert.equal((await album.get()).get("pruning"), true);
      const remaining = (await photos.get()).size;
      assert.ok(remaining < 304 && remaining > rows.length);
      version = "changed while pruning";
      rows.push(...removed);
      await turn(); await incomplete(previous);
      assert.equal((await photos.get()).size, remaining);
      await finish();
      assert.equal((await photos.get()).size, 304);
    });
    await t.test("E: losing the lease immediately before pruning fences deletion and cursor updates", async () => {
      const removed = rows.pop();
      await turn();
      let replacement;
      beforeAbsence = async () => {
        await album.update({ owner: "replacement", leaseUntil: Date.now() + 60000 });
        replacement = (await album.get()).data();
      };
      await turn();
      beforeAbsence = null;
      assert.deepEqual((await album.get()).data(), replacement);
      assert.equal((await photos.doc(removed.sourceId).get()).exists, true);
      await album.update({ owner: "", leaseUntil: 0 });
      rows.push(removed); version = "replacement rescan";
      await turn();
      await album.update({ retryAt: 0 });
      await finish();
    });
    await t.test("F: validated removal deletes only the absent photo and direct media stays unavailable", async () => {
      const removed = rows.pop();
      version = "legitimate deletion";
      await finish();
      assert.equal((await photos.doc(removed.sourceId).get()).exists, false);
      assert.equal((await photos.get()).size, rows.length);
      const media = await request(galleryUrl + "/sm." + removed.sourceId);
      assert.ok([404, 503].includes(media.status));
      await media.body?.cancel();
    });
    await t.test("G: interruption after three pages preserves valid photos and a retry reconciles", async () => {
      const removed = rows.shift();
      version = "interrupted";
      failAtStart = 151;
      const previous = (await album.get()).get("lastSuccess");
      await turn();
      const state = (await album.get()).data();
      assert.equal(state.page, 151);
      assert.equal(state.lastSuccess, previous);
      assert.equal((await photos.get()).size, rows.length + 1);
      assert.equal((await request(galleryUrl)).status, 200);
      failAtStart = undefined;
      await album.update({ retryAt: 0 });
      await finish();
      assert.equal((await photos.doc(removed.sourceId).get()).exists, false);
      assert.equal((await photos.get()).size, rows.length);
    });
    await t.test("updated, removed and duplicate provider records reconcile idempotently", async () => {
      rows.splice(0, rows.length, { ...rows[1], caption: "updated" }, { ...rows[1], caption: "updated" });
      version = "two";
      await worker.syncEventAlbum(id, true);
      assert.match((await album.get()).get("error"), /Incomplete/);
      rows.pop();
      await album.update({ retryAt: 0 });
      await finish();
      assert.equal((await photos.get()).size, 1);
      assert.equal((await photos.doc(rows[0].sourceId).get()).get("caption"), "updated");
      await worker.syncEventAlbum(id, true);
      assert.equal((await photos.get()).size, 1);
      const calls = starts.length;
      await album.update({ nextCheck: 0 });
      await worker.syncScheduledAlbums();
      assert.equal(starts.length, calls);
    });
    await t.test("transient failure preserves the index, rate limits defer retries and revoked access suppresses discovery", async () => {
      failure = Object.assign(new Error("private upstream details"), { code: 500 });
      await worker.syncEventAlbum(id, true);
      assert.equal((await (await request(galleryUrl)).json()).length, 2);
      const state = (await album.get()).data();
      assert.ok(state.retryAt > Date.now());
      assert.doesNotMatch(state.error, /upstream/);
      const prior = probes;
      await worker.syncEventAlbum(id, true);
      assert.equal(probes, prior);
      await album.update({ retryAt: 0 });
      failure = Object.assign(new Error("limited"), { code: 429, retryAt: Date.now() + 180000 });
      await worker.syncEventAlbum(id, true);
      assert.ok((await quota.get()).get("retryAt") >= failure.retryAt);
      await album.update({ retryAt: 0 });
      const limited = probes;
      await worker.syncEventAlbum(id, true);
      assert.equal(probes, limited);
      await quota.delete();
      failure = Object.assign(new Error("denied"), { code: 403 });
      await worker.syncEventAlbum(id, true);
      assert.deepEqual((await (await request(galleryUrl)).json()).map(p => p.id), ["visible"]);
      await album.update({ retryAt: 0 });
      failure = null;
      await worker.syncEventAlbum(id, true);
      assert.equal((await album.get()).get("blocked"), false);
    });
    await t.test("global newest-first pages interleave sources, ties and missing timestamps across page boundaries", async () => {
      const { Timestamp } = require("firebase-admin/firestore");
      const local = db.doc(event).collection("gallery");
      const fixture = [];
      const batch = db.batch();
      const base = Date.UTC(2025, 0, 1);
      for (let i = 0; i < 85; i++) {
        const remote = i % 2 === 0;
        const ms = i < 32 ? 0 : base + Math.floor(i / 5) * 1000;
        const sourceId = "order" + String(i).padStart(2, "0");
        const mediaId = remote ? "sm." + sourceId : sourceId;
        const ref = (remote ? photos : local).doc(sourceId);
        const galleryKey = ordering.galleryOrderKey(ms, mediaId);
        const data = remote ? { sourceId, provider: "smugmug", uploadedMs: ms } :
          { storagePath: event + "/gallery/" + sourceId + "/photo.jpg", ...(ms ? { uploadedAt: Timestamp.fromMillis(ms) } : {}) };
        // Existing Firebase docs without a key exercise the legacy reader.
        batch.set(ref, { ...data, visible: true, ...(remote ? { galleryKey } : {}) });
        fixture.push({ ref, ms, mediaId, galleryKey });
      }
      await batch.commit();
      async function checkPages() {
        const ids = [];
        let cursor = "";
        do {
          const response = await request(galleryUrl + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
          assert.equal(response.status, 200);
          const page = await response.json();
          assert.ok(page.length <= 25);
          ids.push(...page.map(p => p.id));
          assert.ok(ids.length <= 87);
          cursor = response.headers.get("X-Gallery-Next");
        } while (cursor);
        const expected = [...fixture, { ms: 0, mediaId: "visible" }, { ms: 0, mediaId: "sm." + rows[0].sourceId }]
          .sort((a,b) => b.ms - a.ms || (a.mediaId < b.mediaId ? -1 : 1)).map(x => x.mediaId);
        assert.deepEqual(ids, expected);
      }
      try {
        await checkPages();
        const backfill = db.batch();
        for (const row of fixture) backfill.update(row.ref, { galleryKey: row.galleryKey });
        backfill.update(local.doc("visible"), { galleryKey: ordering.galleryOrderKey(0, "visible") });
        backfill.update(local.doc("hidden"), { galleryKey: ordering.galleryOrderKey(0, "hidden") });
        await backfill.commit();
        await checkPages();
      } finally {
        const cleanup = db.batch();
        for (const row of fixture) cleanup.delete(row.ref);
        await cleanup.commit();
      }
    });
  } finally {
    await db.recursiveDelete(second);
    await db.recursiveDelete(album);
    await connection.delete();
    await quota.delete();
    await db.doc("_internal/smugSchedule").delete();
    await db.doc(event).update({ smugmugConnected: false });
  }
};
