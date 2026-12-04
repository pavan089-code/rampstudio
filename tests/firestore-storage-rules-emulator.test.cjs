const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash, generateKeyPairSync, randomBytes, randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const sharp = require("sharp");
const { cert, initializeApp: initializeAdmin, deleteApp: deleteAdmin } = require("firebase-admin/app");
const { getAuth: getAdminAuth } = require("firebase-admin/auth");
const { getFirestore: getAdminFirestore, Timestamp } = require("firebase-admin/firestore");
const { getStorage: getAdminStorage } = require("firebase-admin/storage");
const { initializeApp, deleteApp } = require("firebase/app");
const { connectAuthEmulator, getAuth, signInWithCustomToken } = require("firebase/auth");
const {
  collection, connectFirestoreEmulator, deleteDoc, doc, getDocFromServer, getDocsFromServer,
  getFirestore, query, setDoc, updateDoc, where,
} = require("firebase/firestore");
const { connectStorageEmulator, deleteObject, getBytes, getMetadata, getStorage, listAll, ref, updateMetadata, uploadBytes, uploadBytesResumable } = require("firebase/storage");

const projectId = "demo-ramp-bootstrap-test";
const bucketName = `${projectId}.appspot.com`;
const origin = "http://127.0.0.1:13214";
const enabled = process.env.RAMP_RULES_EMULATOR_TEST === "1";

function denied(operation) {
  return assert.rejects(operation, { code: "permission-denied" });
}

function storageDenied(operation) {
  return assert.rejects(operation, { code: "storage/unauthorized" });
}

async function startApp(t, credentials) {
  const child = spawn(process.execPath, [require.resolve("next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", "13214"], {
    env: {
      ...process.env, ...credentials, BOOTSTRAP_ADMIN_EMAIL: "", CRON_SECRET: "local-emulator-cron",
      SMUGMUG_API_Key: "", SMUGMUG_API_KEY: "", SMUGMUG_API_Secret: "", SMUGMUG_API_SECRET: "",
      SMUGMUG_ACCESS_TOKEN: "", SMUGMUG_ACCESS_TOKEN_SECRET: "",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: projectId, NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: bucketName,
    },
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => child.kill());
  for (let attempt = 0; attempt < 60 && child.exitCode === null; attempt++) {
    const response = await fetch(`${origin}/events`, { signal: AbortSignal.timeout(500) }).catch(() => null);
    if (response?.ok) {
      await response.body?.cancel();
      return;
    }
    await delay(250);
  }
  assert.fail("Build with the demo project, then start the candidate rules emulators.");
}

test("Ramp Studio V1 candidate rules and server authorization", { skip: !enabled, timeout: 150_000 }, async (t) => {
  // Bind the Admin SDK, browser SDK and Next.js to the same fixed loopback demo services.
  process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:29099";
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:28080";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:29199";
  process.env.STORAGE_EMULATOR_HOST = "http://127.0.0.1:29199";
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const clientEmail = `test@${projectId}.iam.gserviceaccount.com`;
  const admin = initializeAdmin({ projectId, storageBucket: bucketName, credential: cert({ projectId, clientEmail, privateKey }) });
  t.after(() => deleteAdmin(admin));
  const adminAuth = getAdminAuth(admin);
  const db = getAdminFirestore(admin);
  const bucket = getAdminStorage(admin).bucket();
  const suffix = randomUUID();

  async function client(role) {
    const uid = role ? `${role}-${suffix}` : null;
    const app = initializeApp({ projectId, apiKey: "demo-key", storageBucket: bucketName }, uid || `guest-${suffix}`);
    t.after(() => deleteApp(app));
    const auth = getAuth(app);
    const firestore = getFirestore(app);
    const storage = getStorage(app);
    connectAuthEmulator(auth, "http://127.0.0.1:29099", { disableWarnings: true });
    connectFirestoreEmulator(firestore, "127.0.0.1", 28080);
    connectStorageEmulator(storage, "127.0.0.1", 29199);
    if (uid) {
      await adminAuth.createUser({ uid, email: `${uid}@example.invalid`, emailVerified: true });
      if (role !== "missing") await db.doc(`users/${uid}`).set({ role });
      const fakeClaim = role === "viewer" ? { admin: true, role: "super_admin" } : undefined;
      await signInWithCustomToken(auth, await adminAuth.createCustomToken(uid, fakeClaim));
    }
    return { uid, auth, firestore, storage, doc: (path) => doc(firestore, path), file: (path) => ref(storage, path) };
  }

  const [guest, viewer, missing, manager, owner] = await Promise.all([null, "viewer", "missing", "admin", "super_admin"].map(client));
  const id = `gallery-${suffix}`;
  const slug = `release-${suffix}`;
  const event = `events/${id}`;
  const draft = `events/draft-${suffix}`;
  const cleanup = `events/cleanup-${suffix}`;
  const photo = `${event}/gallery/visible`;
  const hidden = `${event}/gallery/hidden`;
  const announcement = `${event}/announcements/public`;
  const analytics = `eventAnalytics/${id}`;
  const storagePath = `${photo}/legacy.png`;
  const publicLegacy = `event-images/${id}/hero.png`;
  const publicVideo = `event-videos/${id}/cover.mp4`;
  const publicThumbnail = `event-thumbnails/${id}/social.png`;
  const publicFileUrl = (path) => `http://127.0.0.1:29199/v0/b/${bucketName}/o/${encodeURIComponent(path)}?alt=media`;
  const booking = `bookings/${suffix}`;
  const marker = `_internal/rules-fixture-${suffix}`;
  const session = `_adminSessions/rules-fixture-${suffix}`;
  const settings = `settings/rules-fixture-${suffix}`;
  const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: "gold" } }).png().toBuffer();
  const fixtures = {
    [event]: { title: "Public fixture title", slug, published: true, status: "published",
      heroImage: publicFileUrl(publicLegacy), coverVideo: publicFileUrl(publicVideo), ogImage: publicFileUrl(publicThumbnail),
      sections: { gallery: true, announcements: true, countdown: false }, lifecycle: { endDateTime: "2077-03-02T13:59:00" },
      privateFixture: "RAW_RECORD_FIELD" },
    [draft]: { title: "Draft", published: false, status: "draft", sections: { gallery: true } },
    [cleanup]: { published: false, status: "archived", deletingGallery: true },
    [photo]: { visible: true, downloadEnabled: true, storagePath, fileName: "legacy.png", downloadUrl: "LEGACY_TOKEN_SENTINEL" },
    [hidden]: { visible: false, downloadEnabled: true, storagePath: `${hidden}/legacy.png` },
    [announcement]: { title: "Guest announcement", message: "Welcome", status: "published", published: true, privateFixture: "RAW_ANNOUNCEMENT_FIELD" },
    [`${event}/announcements/contradictory`]: { title: "CONTRADICTORY_DRAFT", status: "draft", published: true },
    [`${event}/announcements/unpublished`]: { title: "UNPUBLISHED_ANNOUNCEMENT", status: "published", published: false },
    [`${event}/announcements/no-status`]: { title: "MISSING_ANNOUNCEMENT_STATUS", published: true },
    [analytics]: { eventId: id, counts: {} },
    [booking]: { email: "fixture@example.invalid" },
    [`${booking}/notes/one`]: { content: "internal" },
    [`${booking}/notifications/one`]: { message: "internal" },
    [settings]: { studioName: "fixture" },
    [marker]: { consumed: true },
    [session]: { expiresAt: new Date() },
  };
  const seed = db.batch();
  for (const [path, data] of Object.entries(fixtures)) seed.set(db.doc(path), data);
  await seed.commit();
  await Promise.all([storagePath, publicLegacy].map((path) => bucket.file(path).save(png, { contentType: "image/png", resumable: false })));

  await t.test("published and draft documents, gallery metadata and CRM reads stay private", async () => {
    for (const client of [guest, viewer, missing]) {
      for (const path of [event, draft, announcement, photo, hidden, analytics, booking, `${booking}/notes/one`, `${booking}/notifications/one`, settings]) {
        await denied(getDocFromServer(client.doc(path)));
      }
      await denied(getDocsFromServer(query(collection(client.firestore, "events"), where("published", "==", true), where("status", "==", "published"))));
      await denied(getDocsFromServer(query(collection(client.firestore, `${event}/gallery`), where("visible", "==", true))));
    }
    for (const client of [manager, owner]) {
      for (const path of [event, draft, announcement, photo, hidden, analytics, booking, `${booking}/notes/one`, `${booking}/notifications/one`, settings]) {
        assert.ok((await getDocFromServer(client.doc(path))).exists(), path);
      }
      assert.ok((await getDocsFromServer(collection(client.firestore, `${event}/gallery`))).size >= 2);
    }
  });

  await t.test("RBAC and unmatched paths deny role escalation, guest writes and access to server internals", async () => {
    const self = viewer.doc(`users/${viewer.uid}`);
    assert.equal((await getDocFromServer(self)).get("role"), "viewer");
    await denied(getDocFromServer(guest.doc(`users/${viewer.uid}`)));
    await denied(getDocFromServer(viewer.doc(`users/${manager.uid}`)));
    assert.equal((await getDocFromServer(manager.doc(`users/${viewer.uid}`))).get("role"), "viewer");
    await denied(updateDoc(self, { role: "super_admin" }));
    await denied(updateDoc(owner.doc(`users/${viewer.uid}`), { role: "admin" }));
    for (const client of [guest, viewer, missing, manager, owner]) {
      for (const path of [marker, session, `${event}/rsvps/one`, `${event}/guestbook/one`, "rsvps/one", "guestbook/one"]) {
        await denied(getDocFromServer(client.doc(path)));
        await denied(setDoc(client.doc(path), { test: true }));
      }
    }
  });

  await t.test("browser admins can edit normal event data but cannot bypass server-owned writes", async () => {
    for (const client of [guest, viewer, missing, manager, owner]) {
      await denied(setDoc(client.doc(`${event}/gallery/new`), { visible: true }));
      await denied(updateDoc(client.doc(photo), { downloadEnabled: true }));
      await denied(deleteDoc(client.doc(photo)));
      await denied(setDoc(client.doc(analytics), { counts: { qr_scan: 100 } }));
      await denied(deleteDoc(client.doc(analytics)));
      await denied(deleteDoc(client.doc(event)));
      await denied(setDoc(client.doc(`${booking}/notifications/new`), { message: "invalid" }));
    }
    await denied(updateDoc(viewer.doc(event), { published: false }));
    await denied(setDoc(guest.doc(`bookings/new-${suffix}`), { email: "guest@example.invalid" }));
    for (const client of [manager, owner]) {
      const newEvent = client.doc(`events/new-${client.uid}`);
      await denied(setDoc(newEvent, { published: false, deletingGallery: false }));
      await setDoc(newEvent, { status: "draft", published: false });
      await updateDoc(newEvent, { status: "published", published: true });
      await denied(updateDoc(newEvent, { deletingGallery: true }));
      await denied(updateDoc(client.doc(cleanup), { title: "Race with cleanup" }));
      await denied(setDoc(client.doc(`${cleanup}/announcements/new`), { title: "Race with cleanup" }));
      await setDoc(doc(newEvent, "announcements", "new"), { title: "Allowed" });
      await updateDoc(client.doc(booking), { status: "confirmed" });
      await updateDoc(client.doc(`${booking}/notes/one`), { content: "edited" });
      await updateDoc(client.doc(settings), { studioName: "edited" });
    }
  });

  await t.test("private legacy Storage originals deny guest access and direct mutations", async () => {
    for (const client of [guest, viewer, missing, manager, owner]) {
      await storageDenied(uploadBytes(client.file(`${photo}/new.png`), png, { contentType: "image/png" }));
      await storageDenied(deleteObject(client.file(storagePath)));
      await storageDenied(listAll(client.file(photo)));
      assert.equal((await getMetadata(client.file(publicLegacy))).contentType, "image/png");
      await storageDenied(listAll(client.file(`event-images/${id}`)));
    }
    for (const client of [guest, viewer, missing]) {
      await storageDenied(getMetadata(client.file(storagePath)));
      await storageDenied(getBytes(client.file(storagePath)));
    }
    for (const client of [manager, owner]) {
      assert.equal((await getMetadata(client.file(storagePath))).contentType, "image/png");
      await uploadBytes(client.file(`event-thumbnails/${id}/${client.uid}.png`), png, { contentType: "image/png" });
      await storageDenied(uploadBytes(client.file(`event-videos/${id}/invalid.mp4`), png, { contentType: "image/png" }));
    }
  });

  await t.test("legacy image, video and thumbnail objects remain publicly readable and deletable only by admins", async () => {
    const fixtures = [
      { path: publicLegacy, contentType: "image/png", bytes: png },
      { path: publicVideo, contentType: "video/mp4", bytes: Buffer.from("legacy video fixture bytes") },
      { path: publicThumbnail, contentType: "image/png", bytes: png },
    ];
    for (const { path, contentType, bytes } of fixtures) {
      const deletionPath = path.replace(/\/([^/]+)$/, "/delete-$1");
      await storageDenied(uploadBytes(manager.file(deletionPath), bytes, { contentType: "text/plain" }));
      await uploadBytes(manager.file(deletionPath), bytes, { contentType });
      await storageDenied(updateMetadata(manager.file(deletionPath), { contentType: "text/plain" }));
      await updateMetadata(manager.file(deletionPath), { contentType, cacheControl: "no-cache" });
      assert.deepEqual(Buffer.from(await getBytes(guest.file(deletionPath))), bytes);
      for (const client of [guest, viewer, missing]) await storageDenied(deleteObject(client.file(deletionPath)));
      await deleteObject(manager.file(deletionPath));
      await assert.rejects(getMetadata(guest.file(deletionPath)), { code: "storage/object-not-found" });
      // Retain a separate fixture at the configured public URL for the microsite test.
      await uploadBytes(owner.file(path), bytes, { contentType });
      const response = await fetch(publicFileUrl(path), { signal: AbortSignal.timeout(8000) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), contentType);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
  });

  await startApp(t, { FIREBASE_PROJECT_ID: projectId, FIREBASE_CLIENT_EMAIL: clientEmail, FIREBASE_PRIVATE_KEY: privateKey });
  const galleryUrl = `/api/events/${id}/gallery`;
  const imageUrl = `${galleryUrl}/visible`;
  const adminPhotoUrl = `/api/admin/events/${id}/gallery/visible`;
  const request = (path, options = {}) => fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(8000), ...options });
  const sendJson = (path, method, body, headers = {}) => request(path, {
    method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const status = async (promise, expected) => {
    const response = await promise;
    assert.equal(response.status, expected, `${new URL(response.url).pathname} status`);
    await response.body?.cancel();
  };
  const login = async (client) => sendJson("/api/admin/session", "POST", { idToken: await client.auth.currentUser.getIdToken() });

  await t.test("Event Builder create and edit round-trip through Firestore and the published slug", async () => {
    const { createEmptyEvent, moveItem, eventService } = require("./helpers/event-domain.cjs");
    const service = eventService(manager.firestore);
    const input = { ...createEmptyEvent(), title: "Studio celebration", slug: "builder-" + suffix };
    const row = { id: "ceremony", title: "Ceremony", description: "", date: "2027-01-30",
      startTime: "20:00", endTime: "01:00", endDate: "2027-01-31", location: "", order: 0 };
    input.schedule = [row, { ...row, id: "dinner", title: "Dinner", order: 1 }];
    const eventId = await service.create(input);
    await status(request("/events/" + input.slug), 404);
    await assert.rejects(service.create(input), /already in use/);
    const loaded = await service.getById(eventId);
    const createdAt = loaded.createdAt.toMillis();
    loaded.theme = "mandala";
    loaded.background = { overlay: 67, position: "right", mobilePosition: "left", animated: false };
    loaded.schedule = moveItem(loaded.schedule, 1, -1);
    loaded.sections.schedule = true;
    await service.update(eventId, { ...loaded, published: true, status: "published" });
    const edited = await service.getById(eventId);
    assert.deepEqual(edited.background, loaded.background);
    assert.equal(edited.theme, "mandala");
    assert.equal(edited.createdAt.toMillis(), createdAt);
    assert.deepEqual(edited.schedule.map(item => item.id), ["dinner", "ceremony"]);
    assert.equal(edited.schedule[0].endDate, row.endDate);
    const page = await request("/events/" + input.slug);
    assert.equal(page.status, 200);
    const markup = await page.text();
    assert.match(markup, /Dinner/);
    assert.match(markup, /invitations\/mandala\.webp/);
    await service.update(eventId, { ...edited, sections: { ...edited.sections, schedule: false } });
    const hidden = await request("/events/" + input.slug);
    assert.equal(hidden.status, 200);
    assert.doesNotMatch(await hidden.text(), /id="schedule"/);
  });

  await t.test("a design selected at creation survives edits, unpublication and republication", async () => {
    const { createEmptyEvent, eventService } = require("./helpers/event-domain.cjs");
    const service = eventService(manager.firestore);
    const input = { ...createEmptyEvent(), title: "Design review", slug: "review-" + suffix, theme: "rose",
      hosts: [{ id: "family", name: "Host family", role: "Hosts", description: "", image: "", order: 0 }],
      background: { overlay: 65, position: "left", mobilePosition: "right", animated: false } };
    const id = await service.create(input);
    const url = "/events/" + input.slug;
    const initial = await service.getById(id);
    assert.equal(initial.theme, "rose");
    assert.deepEqual(initial.background, input.background);
    const background = { ...input.background, position: "center" };
    for (const [theme, mode] of [["rose", "before"], ["temple", "live"], ["moonlight", "after"], ["arc", "before"]]) {
      await service.update(id, { ...await service.getById(id), theme, background, status: "published", published: true,
        lifecycle: { ...input.lifecycle, mode } });
      const current = await service.getById(id);
      assert.equal(current.theme, theme);
      assert.deepEqual(current.background, background);
      assert.deepEqual(current.hosts, input.hosts);
      const response = await request(url);
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.ok(html.includes("/invitations/" + theme + ".webp"));
      assert.ok(html.includes('data-event-lifecycle="' + mode + '"'));
      await service.update(id, { ...current, published: false, status: "draft" });
      await status(request(url), 404);
      assert.equal((await service.getById(id)).theme, theme);
    }
    const draft = await service.getById(id);
    await service.update(id, { ...draft, published: true, status: "published" });
    assert.deepEqual((await service.getById(id)).background, background);
    assert.match(await (await request(url)).text(), /invitations\/arc\.webp/);
  });

  await t.test("an unconfigured SmugMug connection leaves the invitation, YouTube player and Firebase gallery available", async () => {
    const connection = db.doc(`${event}/integrations/smugmug`);
    await connection.set({ albumKey: "fixture", publicLinkAcknowledged: true });
    await db.doc(event).update({ smugmugConnected: true, "sections.livestream": true,
      media: { livestreamEnabled: true, livestreamStatus: "live", livestreamProvider: "youtube",
        livestreamUrl: "https://www.youtube.com/watch?v=abcdefghijk" } });
    try {
      const list = await request(galleryUrl);
      assert.equal(list.headers.get("X-Gallery-Partial"), "1");
      assert.deepEqual((await list.json()).map(photo => photo.id), ["visible"]);
      await status(request(`${galleryUrl}/sm.abc`), 503);
      const page = await request(`/events/${slug}`);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /Public fixture title/);
      assert.match(html, /Live now/);
      assert.match(html, /embed\/abcdefghijk/);
      assert.doesNotMatch(html, /P0_FIXTURE_|SMUGMUG_ACCESS_TOKEN/);
    } finally {
      await connection.delete();
      await db.doc(event).update({ smugmugConnected: false, "sections.livestream": false });
    }
  });

  await t.test("SmugMug photo synchronization", async syncTest => {
    await require("./helpers/gallery-sync.cjs")(syncTest, { db, event, id, request, galleryUrl, login, manager, guest });
  });

  await t.test("only public static photos enter the shared optimizer", async () => {
    const optimize = source => "/_next/image?" + new URLSearchParams({ url: source, w: "640", q: "75" });
    for (const source of ["/rew1.jpg", "/found.PNG", "/marraige/wed2.jpeg"]) {
      const result = await request(optimize(source));
      assert.equal(result.status, 200);
      assert.ok((await sharp(Buffer.from(await result.arrayBuffer())).metadata()).width);
    }
    for (const source of [imageUrl, imageUrl + "?w=640", imageUrl + "?download=1", galleryUrl + "/sm.fixture"]) {
      await status(request(optimize(source)), 400);
    }
  });

  await t.test("revoking the gallery denies both the direct preview and original", async () => {
    await status(request(imageUrl), 200);
    await status(request(imageUrl + "?download=1"), 200);
    await db.doc(event).update({ "sections.gallery": false });
    try {
      for (const suffix of ["", "?w=640", "?download=1"]) {
        const result = await request(imageUrl + suffix);
        assert.equal(result.status, 404);
        assert.equal(result.headers.get("cache-control"), "private, no-store");
      }
      await status(request("/_next/image?" + new URLSearchParams({ url: imageUrl, w: "828", q: "75" })), 400);
    } finally {
      await db.doc(event).update({ "sections.gallery": true });
    }
  });

  await t.test("Admin SDK public routes expose only guest content and honor event and photo gates", async () => {
    const redirect = await request(`/e/${id}?source=qr`);
    assert.equal(redirect.status, 307);
    assert.match(redirect.headers.get("location"), new RegExp(`/events/${slug}\\?source=qr#gallery$`));
    const page = await request(`/events/${slug}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Public fixture title/);
    assert.match(html, /Guest announcement/);
    assert.match(html, /hero\.png/);
    assert.match(html, /social\.png/);
    assert.doesNotMatch(html, /RAW_RECORD_FIELD|RAW_ANNOUNCEMENT_FIELD|CONTRADICTORY_DRAFT|UNPUBLISHED_ANNOUNCEMENT|MISSING_ANNOUNCEMENT_STATUS|2077-03-02T/);
    await status(request(`/e/draft-${suffix}`), 404);
    await status(request(`/api/events/draft-${suffix}/gallery`), 404);
    await status(request(`${galleryUrl}/hidden?download=1`), 404);
    await status(request(`${galleryUrl}/missing`), 404);
    await status(request(`${imageUrl}?preview=1`), 404);
    const [publicPhoto] = await (await request(galleryUrl)).json();
    assert.equal(publicPhoto.id, "visible");
    assert.equal(publicPhoto.downloadEnabled, true);
    assert.deepEqual(Object.keys(publicPhoto).sort(), ["altText", "caption", "downloadEnabled", "downloadUrl", "height", "id", "width"]);
    const view = await request(`${imageUrl}?w=320`);
    assert.equal(view.status, 200);
    assert.equal((await sharp(Buffer.from(await view.arrayBuffer())).metadata()).width, 320);
    for (const [eventAllowed, photoAllowed] of [[false, false], [true, false], [false, true], ["true", true], [true, true]]) {
      await db.doc(event).update({ "media.galleryDownloadsEnabled": eventAllowed });
      await db.doc(photo).update({ downloadEnabled: photoAllowed });
      const download = request(`${imageUrl}?download=1`);
      if (eventAllowed === true && photoAllowed) {
        const response = await download;
        assert.equal(response.status, 200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
      } else {
        await status(download, 404);
      }
    }
    await db.doc(event).update({ "sections.gallery": false });
    await status(request(galleryUrl), 404);
    await status(request(imageUrl), 404);
    await status(request(`${imageUrl}?download=1`), 404);
  });

  await t.test("microsite hides disabled announcements and rejects either unpublished parent state", async () => {
    const eventRef = db.doc(event);
    try {
      await eventRef.update({ "sections.announcements": false, heroImage: "" });
      const page = await request(`/events/${slug}`);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /Public fixture title/);
      assert.match(html, /cover\.mp4/);
      assert.doesNotMatch(html, /Guest announcement|Welcome|id="announcements"/);
      for (const state of [{ status: "draft", published: true }, { status: "published", published: false }]) {
        await eventRef.update({ ...state, "sections.announcements": true });
        const unavailable = await request(`/events/${slug}`);
        assert.equal(unavailable.status, 404);
        assert.doesNotMatch(await unavailable.text(), /Guest announcement|RAW_ANNOUNCEMENT_FIELD/);
        await status(request(`/e/${id}`), 404);
      }
    } finally {
      await eventRef.update({ status: "published", published: true, "sections.announcements": true, heroImage: publicFileUrl(publicLegacy) });
    }
  });

  await t.test("analytics API rejects spoofed download events, disabled galleries and oversized bodies", async () => {
    const path = "/api/events/analytics";
    const eventId = id;
    await status(sendJson(path, "POST", { eventId, type: "photo_download" }), 400);
    await status(sendJson(path, "POST", { eventId, type: "gallery_open" }), 404);
    await status(sendJson(path, "POST", { eventId: `draft-${suffix}`, type: "qr_scan" }), 404);
    await status(sendJson(path, "POST", { eventId, type: "qr_scan" }, { "sec-fetch-site": "cross-site" }), 403);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ eventId, type: "qr_scan", padding: "x".repeat(1024) })));
        controller.close();
      },
    });
    await status(request(path, { method: "POST", body, duplex: "half", headers: { "content-type": "application/json" } }), 413);
    await status(sendJson(path, "POST", { eventId, type: "qr_scan", counts: { qr_scan: 500 } }), 200);
    assert.equal((await db.doc(analytics).get()).get("counts.qr_scan"), 1);
  });

  await t.test("reserved Firebase upload retries, byte verification, delivery and deletion", async () => {
    await db.doc(event).update({ "sections.gallery": true, "media.galleryDownloadsEnabled": true });
    // Exceed the Firebase SDK's resumable-upload threshold with a real image.
    const bytes = await sharp(randomBytes(512 * 512 * 3), { raw: { width: 512, height: 512, channels: 3 } }).png().toBuffer();
    const hash = createHash("sha256").update(bytes).digest("hex");
    const url = `/api/admin/events/${id}/gallery/${hash}`;
    const record = db.doc(`${event}/gallery/${hash}`);
    const sessionResponse = await login(manager);
    assert.equal(sessionResponse.status, 200);
    const cookie = sessionResponse.headers.get("set-cookie").split(";")[0];
    const headers = { cookie };
    const upload = { fileName: "camera.png", contentType: "image/png", size: bytes.length, order: 5, downloadEnabled: true };
    const reserve = (path = url, details = upload) => sendJson(path, "PUT", details, headers);
    const finish = (leaseId, path = url, session = headers) => sendJson(path, "POST", { leaseId }, session);
    await status(sendJson(url, "PUT", upload), 401);
    await status(reserve(url, { ...upload, contentType: "image/gif" }), 400);
    await status(reserve(url, { ...upload, size: 8 * 1024 * 1024 }), 400);
    await status(finish(randomUUID()), 409);

    const first = await reserve();
    assert.equal(first.status, 200);
    const reservation = await first.json();
    const oldPath = reservation.storagePath;
    assert.equal(reservation.state, "upload");
    assert.equal(oldPath, `events/${id}/gallery/${hash}/${reservation.leaseId}.png`);
    assert.equal((await record.get()).get("uploadUid"), manager.uid);
    assert.equal((await record.get()).get("visible"), false);
    await status(finish(undefined), 400);
    assert.deepEqual(await (await finish(reservation.leaseId)).json(), { complete: false });
    const otherLogin = await login(owner);
    assert.equal(otherLogin.status, 200);
    const otherHeaders = { cookie: otherLogin.headers.get("set-cookie").split(";")[0] };
    const [otherRenewal, ownerRenewal] = await Promise.all([
      sendJson(url, "PUT", upload, otherHeaders),
      reserve(),
    ]);
    assert.equal(otherRenewal.status, 409);
    assert.deepEqual(await ownerRenewal.json(), reservation);
    await status(finish(reservation.leaseId, url, otherHeaders), 409);
    await status(request(url, { method: "DELETE", headers }), 409);
    const oldMetadata = { contentType: "image/png", customMetadata: { eventId: id, mediaId: hash, uploadLeaseId: reservation.leaseId } };
    for (const client of [guest, viewer, missing, owner]) {
      await storageDenied(uploadBytes(client.file(oldPath), bytes, oldMetadata));
    }
    await storageDenied(uploadBytes(manager.file(oldPath), bytes.subarray(1), oldMetadata));
    await storageDenied(uploadBytes(manager.file(oldPath), bytes, { ...oldMetadata, contentType: "image/webp" }));
    await storageDenied(uploadBytes(manager.file(oldPath), bytes, { ...oldMetadata, customMetadata: { ...oldMetadata.customMetadata, eventId: "wrong" } }));
    await storageDenied(uploadBytes(manager.file(oldPath + "-other"), bytes, oldMetadata));
    await db.doc(record.path).update({ uploadExpiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await storageDenied(uploadBytes(manager.file(oldPath), bytes, oldMetadata));
    await status(finish(reservation.leaseId), 409);
    const takeover = await sendJson(url, "PUT", upload, otherHeaders);
    assert.equal(takeover.status, 200);
    const { leaseId, storagePath: path } = await takeover.json();
    assert.notEqual(leaseId, reservation.leaseId);
    assert.notEqual(path, oldPath);
    assert.equal((await record.get()).get("uploadUid"), owner.uid);
    const metadata = { ...oldMetadata, customMetadata: { ...oldMetadata.customMetadata, uploadLeaseId: leaseId } };
    await storageDenied(uploadBytes(owner.file(path), bytes, oldMetadata));

    const progress = [];
    const task = uploadBytesResumable(owner.file(path), bytes, metadata);
    task.on("state_changed", (snapshot) => progress.push(snapshot.bytesTransferred));
    await task;
    assert.ok(progress.includes(bytes.length));
    await status(request(`${galleryUrl}/${hash}`), 404);
    await status(finish(reservation.leaseId), 409);
    await status(finish(reservation.leaseId, url, otherHeaders), 409);
    await status(finish(leaseId), 409);
    assert.equal((await record.get()).get("visible"), false);
    const completions = await Promise.all([finish(leaseId, url, otherHeaders), finish(leaseId, url, otherHeaders)]);
    for (const completion of completions) {
      assert.equal(completion.status, 200);
      assert.deepEqual(await completion.json(), { complete: true });
    }
    assert.deepEqual(await (await finish(leaseId, url, otherHeaders)).json(), { complete: true });
    assert.deepEqual(await (await reserve()).json(), { state: "complete" });
    const saved = (await record.get()).data();
    assert.equal(saved.assetState, "ready");
    assert.equal(saved.eventId, id);
    assert.equal(saved.width, 512);
    assert.equal(saved.storageGeneration, (await bucket.file(path).getMetadata())[0].generation);
    assert.equal(saved.height, 512);
    assert.equal(saved.downloadUrl, undefined);
    await storageDenied(uploadBytes(owner.file(path), bytes, metadata));
    await storageDenied(getMetadata(guest.file(path)));
    const view = await request(`${galleryUrl}/${hash}?w=320`);
    assert.equal(view.status, 200);
    assert.equal((await sharp(Buffer.from(await view.arrayBuffer())).metadata()).width, 320);
    const download = await request(`${galleryUrl}/${hash}?download=1`);
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);

    await status(sendJson(url, "PATCH", { caption: "Updated caption", visible: false, downloadEnabled: false }, headers), 204);
    assert.equal((await record.get()).get("caption"), "Updated caption");
    await status(request(`${galleryUrl}/${hash}`), 404);
    await status(sendJson(url, "PATCH", { visible: true }, headers), 204);
    await status(request(`${galleryUrl}/${hash}?download=1`), 404);
    await status(request(url, { method: "DELETE", headers }), 204);
    await status(request(url, { method: "DELETE", headers }), 204);
    assert.equal((await record.get()).exists, false);
    await assert.rejects(bucket.file(path).getMetadata(), { code: 404 });

    const wrongHash = "0".repeat(64);
    const invalid = `/api/admin/events/${id}/gallery/${wrongHash}`;
    const invalidReservation = await (await reserve(invalid)).json();
    await uploadBytes(manager.file(invalidReservation.storagePath), bytes, {
      ...metadata, customMetadata: { eventId: id, mediaId: wrongHash, uploadLeaseId: invalidReservation.leaseId },
    });
    await status(finish(invalidReservation.leaseId, invalid), 422);
    const invalidRecord = db.doc(`${event}/gallery/${wrongHash}`);
    assert.equal((await invalidRecord.get()).get("visible"), false);
    await invalidRecord.update({ uploadExpiresAt: Timestamp.fromMillis(Date.now() - 180_000) });
    await status(request(invalid, { method: "DELETE", headers }), 204);
    assert.equal((await invalidRecord.get()).exists, false);
  });

  await t.test("takeover preserves completed bytes and only their original owner can recover them", async () => {
    const hash = createHash("sha256").update(png).digest("hex");
    const url = `/api/admin/events/${id}/gallery/${hash}`;
    const record = db.doc(`${event}/gallery/${hash}`);
    const [adminA, adminB] = await Promise.all([login(manager), login(owner)]);
    assert.equal(adminA.status, 200);
    assert.equal(adminB.status, 200);
    const headersA = { cookie: adminA.headers.get("set-cookie").split(";")[0] };
    const headersB = { cookie: adminB.headers.get("set-cookie").split(";")[0] };
    const input = { fileName: "recover.png", contentType: "image/png", size: png.length, order: 1, downloadEnabled: false };
    const reserve = (headers) => sendJson(url, "PUT", input, headers);
    const finish = (leaseId, headers) => sendJson(url, "POST", { leaseId }, headers);
    const first = await reserve(headersA);
    assert.equal(first.status, 200);
    const original = await first.json();
    await uploadBytes(manager.file(original.storagePath), png, {
      contentType: input.contentType, customMetadata: { eventId: id, mediaId: hash, uploadLeaseId: original.leaseId },
    });
    const [metadata] = await bucket.file(original.storagePath).getMetadata();
    const deadline = Date.parse(metadata.timeCreated) + 1;
    await record.update({ uploadExpiresAt: Timestamp.fromMillis(deadline) });
    await delay(Math.max(1, deadline - Date.now() + 10));
    await status(finish(original.leaseId, headersA), 409);
    await status(reserve(headersB), 409);
    assert.equal((await record.get()).get("uploadLeaseId"), original.leaseId);

    const recovered = await reserve(headersA);
    assert.equal(recovered.status, 200);
    const retry = await recovered.json();
    assert.equal(retry.storagePath, original.storagePath);
    assert.notEqual(retry.leaseId, original.leaseId);
    await status(finish(original.leaseId, headersA), 409);
    await status(finish(retry.leaseId, headersB), 409);
    assert.deepEqual(await (await finish(retry.leaseId, headersA)).json(), { complete: true });
    assert.deepEqual(await (await finish(retry.leaseId, headersA)).json(), { complete: true });
    assert.equal((await record.get()).get("storageGeneration"), metadata.generation);
    assert.deepEqual(await (await reserve(headersB)).json(), { state: "complete" });
    assert.equal((await db.collection(`${event}/gallery`).where("storagePath", "==", original.storagePath).get()).size, 1);
    await status(request(url, { method: "DELETE", headers: headersA }), 204);
  });

  await t.test("generation mismatch leaves the replacement intact and deletion can retry after it is absent", async () => {
    const mediaId = "generation-match";
    const record = db.doc(`${event}/gallery/${mediaId}`);
    const file = bucket.file(`${record.path}/fixture.png`);
    await file.save(png, { contentType: "image/png", resumable: false });
    const [original] = await file.getMetadata();
    await record.set({ assetState: "ready", visible: true, storagePath: file.name, storageGeneration: original.generation });

    const replacement = Buffer.from("replacement fixture");
    await file.save(replacement, { contentType: "image/png", resumable: false });
    const [current] = await file.getMetadata();
    assert.notEqual(current.generation, original.generation);
    const session = await login(manager);
    assert.equal(session.status, 200);
    const headers = { cookie: session.headers.get("set-cookie").split(";")[0] };
    const remove = () => request(`/api/admin/events/${id}/gallery/${mediaId}`, { method: "DELETE", headers });
    for (const attempt of [1, 2]) {
      await status(remove(), 409);
      assert.equal((await file.getMetadata())[0].generation, current.generation, `attempt ${attempt}`);
      assert.deepEqual((await file.download())[0], replacement);
      const saved = (await record.get()).data();
      assert.equal(saved.visible, false);
      assert.equal(saved.assetState, "deleting");
      assert.equal(saved.deletionGeneration, original.generation);
    }
    await file.delete(); // Dispose of the replacement in the local test fixture only.
    await status(remove(), 204);
    assert.equal((await record.get()).exists, false);
    await status(remove(), 204);
  });

  await t.test("records without a Firebase object are preserved and block destructive cleanup", async () => {
    const otherId = `retired-${suffix}`;
    const otherEvent = db.doc(`events/${otherId}`);
    const record = otherEvent.collection("gallery").doc("a".repeat(64));
    await otherEvent.set({ title: "Archive fixture", published: true, status: "published", sections: { gallery: true } });
    const metadata = { eventId: otherId, imageKitFileId: "retired-fixture", imageKitPath: "/retired/fixture.png", visible: true, downloadEnabled: true, assetState: "ready" };
    await record.set(metadata);
    const result = await login(manager);
    assert.equal(result.status, 200);
    const headers = { cookie: result.headers.get("set-cookie").split(";")[0] };
    const adminEvent = `/api/admin/events/${otherId}`;
    const adminPhoto = `${adminEvent}/gallery/${record.id}`;
    await status(sendJson(adminPhoto, "POST", { leaseId: randomUUID() }, headers), 409);
    await status(request(adminPhoto, { method: "DELETE", headers }), 409);
    await status(request(adminEvent, { method: "DELETE", headers }), 409);
    assert.equal((await otherEvent.get()).get("published"), true);
    assert.deepEqual((await record.get()).data(), metadata);
    const guestPhotos = await request(`/api/events/${otherId}/gallery`);
    assert.deepEqual(await guestPhotos.json(), []);
  });

  await t.test("admin APIs require a registered admin session and recheck the role", async () => {
    await status(sendJson(adminPhotoUrl, "PATCH", { visible: false }), 401);
    const albumRoute = `/api/admin/events/${id}/smugmug`;
    for (const method of ["GET", "PUT", "POST", "DELETE"]) await status(request(albumRoute, { method }), 401);
    await status(login(viewer), 403);
    for (const client of [manager, owner]) {
      const sessionResponse = await login(client);
      assert.equal(sessionResponse.status, 200);
      const cookie = sessionResponse.headers.get("set-cookie").split(";")[0];
      await status(request(`${imageUrl}?preview=1`, { headers: { cookie } }), 200);
      await status(sendJson(adminPhotoUrl, "PATCH", { visible: false }, { cookie }), 204);
      assert.equal((await db.doc(photo).get()).get("visible"), false);
      await db.doc(`users/${client.uid}`).update({ role: "viewer" });
      await status(sendJson(adminPhotoUrl, "PATCH", { visible: true }, { cookie }), 403);
      await status(request(`${imageUrl}?preview=1`, { headers: { cookie } }), 404);
      for (const method of ["GET", "PUT", "POST", "DELETE"]) {
        await status(request(albumRoute, { method, headers: { cookie } }), 403);
      }
    }
    await db.doc(`users/${owner.uid}`).update({ role: "super_admin" });
    const sessionResponse = await login(owner);
    assert.equal(sessionResponse.status, 200);
    const cookie = sessionResponse.headers.get("set-cookie").split(";")[0];
    await status(request(`/api/admin/events/${id}`, { method: "DELETE", headers: { cookie } }), 204);
    assert.equal((await db.doc(event).get()).exists, false);
    assert.equal((await db.doc(photo).get()).exists, false);
    assert.equal((await db.doc(announcement).get()).exists, false);
    assert.equal((await db.doc(analytics).get()).exists, false);
    await assert.rejects(bucket.file(storagePath).getMetadata(), { code: 404 });
  });
});
