const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");
const streams = require("node:stream");
const sharp = require("sharp");

function load(file, modules = {}, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../src", file), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const context = {
    exports: {}, URL, Response, Headers, process: { env: { NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: "fixture" } },
    require(name) {
      assert.ok(name in modules, `Unexpected import: ${name}`);
      return modules[name];
    },
    ...globals,
  };
  vm.runInNewContext(outputText, context);
  return context.exports;
}
const ordering = load("lib/events/gallery-order.ts");
const policy = load("lib/events/gallery-policy.ts");

function smugFixture(env = { SMUGMUG_API_Key: "fixture" }) {
  const state = { downloads: true, hidden: false, host: "photos.smugmug.com", calls: [] };
  const adapter = load("lib/events/smugmug.ts", {
    "server-only": {}, "node:crypto": require("node:crypto"),
    "./gallery-url": { getGalleryMediaUrl: (e, id) => "/api/events/" + e + "/gallery/" + id },
    "./smugmug-http": { async smugMugGet(url, headers) {
      state.calls.push(url.pathname);
      state.lastHeaders = headers;
      if (url.pathname.endsWith("!sizedetails") && state.sizeGate) await state.sizeGate;
      if (state.limited) return new Response(null, { status: 429, headers: { "Retry-After": "180" } });
      if (state.denied) return new Response(null, { status: 401 });
      const photo = { ImageKey: "abc", Date: "2025-03-01T00:00:00Z", IsVideo: false, Hidden: state.hidden,
        Uris: { ImageSizeDetails: { Uri: "/api/v2/image/abc!sizedetails" } } };
      const size = { Url: "https://" + state.host + "/photos/photo.jpg", Width: 640 };
      const responses = {
        "/api/v2/album/album": { Album: { AlbumKey: "album", Name: "Wedding", AllowDownloads: state.downloads } },
        "/api/v2/album/album!images": { AlbumImage: [photo, { ...photo, Hidden: true }, { ...photo, IsVideo: true }], Pages: { Total: 102 } },
        "/api/v2/album/album/image/abc-1": { AlbumImage: photo },
        "/api/v2/image/abc!sizedetails": { ImageSizeDetails: { ImageSizeMedium: size, ImageSizeOriginal: size } },
      };
      if (url.pathname === "/api/v2/album/album/image/abc") return Response.redirect("https://api.smugmug.com" + url.pathname + "-1");
      if (url.pathname === "/photos/photo.jpg") return new Response("fixture", { headers: { "Content-Type": "image/jpeg" } });
      if (!responses[url.pathname]) return new Response(null, { status: 404 });
      if (url.pathname.endsWith("!images")) assert.equal(url.searchParams.get("start"), "51");
      return Response.json({ Code: 200, Response: responses[url.pathname] });
    } },
  }, { process: { env }, AbortSignal });
  return { state, adapter };
}

test("SmugMug pages expose only eligible photo metadata with stable provider IDs", async () => {
  const { adapter } = smugFixture();
  const page = await adapter.readAlbumPage(await adapter.readAlbum("album"), 51);
  assert.equal(page.next, 54);
  assert.equal(page.photos.length, 1);
  assert.equal(page.photos[0].sourceId, "abc");
  assert.equal(page.photos[0].uploadedMs, Date.UTC(2025, 2, 1));
  assert.equal(page.photos[0].downloadUrl, undefined);
  assert.equal(JSON.stringify(page.photos).includes("smugmug.com"), false);
});

test("SmugMug direct delivery verifies membership, visibility, download policy and media origin", async () => {
  const { state, adapter } = smugFixture();
  const read = (key, download) => adapter.readAlbumPhoto(key, "abc", download, 480, new AbortController().signal);
  await assert.rejects(() => read("other", false), error => error.code === 404);
  state.hidden = true;
  assert.equal(await read("album", false), null);
  state.hidden = false;
  state.downloads = false;
  assert.equal(await read("album", true), null);
  state.host = "smugmug.com.example.com";
  assert.equal(await read("album", false), null);
  assert.equal(state.calls.includes("/photos/photo.jpg"), false);
  state.host = "photos.smugmug.com";
  state.downloads = true;
  assert.equal(await new Response((await read("album", true)).body).text(), "fixture");
});

test("unimplemented guest verification modes deny both discovery and downloads", () => {
  const access = policy.guestPhotoAccess({ galleryAccessMode: "verified" });
  assert.equal(access.canView("sm.abc"), false);
  assert.equal(access.canDownload("sm.abc", true), false);
});

test("Builder verifies an album before replacing a connection and disconnects locally", async () => {
  const state = { admin: true, connected: false, deleting: false, album: null };
  class GalleryRequestError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }
  const ref = { get: async () => ({ data: () => state.album }) };
  const db = {
    collection: () => ({ doc: () => ({ collection: () => ({ doc: () => ref }) }) }),
    runTransaction: callback => callback({
      get: async () => ({ exists: true, get: () => state.deleting }),
      set: (_, data) => { state.album = data; },
      update: (_, data) => { state.connected = data.smugmugConnected; },
      delete: () => { state.album = null; },
    }),
  };
  const { adapter } = smugFixture();
  const routes = load("app/api/admin/events/[eventId]/smugmug/route.ts", {
    "@/lib/firebase-admin": { getAdminDb: () => db }, "@/lib/events/gallery-policy": policy,
    "@/lib/events/smugmug": adapter,
    "@/lib/events/gallery-sync": { albumIndex: () => ref, syncStatus: () => ({}) },
    "@/lib/events/gallery-admin": { GalleryRequestError,
      requireGalleryAdmin: async () => { if (!state.admin) throw new GalleryRequestError("Forbidden", 403); },
      galleryAdminError: error => new Response(null, { status: error.status || 500 }),
    },
  });
  const call = (method, key, publicLinkAcknowledged = true) => routes[method](new Request("https://example.test/gallery", {
    method, body: key && JSON.stringify({ albumKey: key, publicLinkAcknowledged }),
  }), { params: Promise.resolve({ eventId: "fixture" }) });
  assert.equal((await call("PUT", "album", false)).status, 400);
  assert.equal(state.connected, false);
  assert.equal((await call("PUT", "album")).status, 200);
  assert.equal(state.connected, true);
  assert.equal((await call("PUT", "missing")).status, 422);
  assert.equal((await (await call("GET")).json()).albumKey, "album");
  state.deleting = true;
  assert.equal((await call("PUT", "album")).status, 404);
  state.deleting = false;
  state.admin = false;
  assert.equal((await call("GET")).status, 403);
  assert.equal((await call("PUT", "album")).status, 403);
  assert.equal((await call("DELETE")).status, 403);
  state.admin = true;
  assert.equal((await call("DELETE")).status, 200);
  assert.equal(state.connected, false);
  assert.equal(state.album, null);
});

test("Instagram settings only accept HTTPS Instagram profile URLs", () => {
  const { getInstagramProfileUrl } = load("lib/events/instagram.ts");
  assert.equal(getInstagramProfileUrl("https://instagram.com/studio.name/?igsh=share"), "https://www.instagram.com/studio.name/");
  for (const input of ["", "javascript:alert(1)", "https://instagram.com.evil.test/studio", "https://instagram.com/p/photo", "https://user@instagram.com/studio", "https://instagram.com/accounts/"]) {
    assert.equal(getInstagramProfileUrl(input), "");
  }
});

test("promotion acknowledgement persists for this event across page mounts and does not require a follow", () => {
  const session = new Map();
  const effects = [];
  const jsx = (type, props) => ({ type, props });
  const gallery = load("components/events/public/LiveEventGallery.tsx", {
    react: {
      useState: (initial) => [initial, () => {}],
      useEffect: (_effect, dependencies) => effects.push(dependencies[1]),
      useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "./EventGallery": {},
  }, { sessionStorage: { getItem: (key) => session.get(key), setItem: (key, value) => session.set(key, value) } }).default;
  const props = { eventId: "event1", instagramUrl: "https://www.instagram.com/studio/", lifecycle: {} };
  const find = (node, type) => {
    if (node?.type === type) return node;
    return [].concat(node?.props?.children || []).map((child) => find(child, type)).find(Boolean);
  };
  const gate = gallery(props);
  assert.equal(effects.at(-1), false);
  assert.equal(find(gate, "a").props.href, props.instagramUrl);
  find(gate, "button").props.onClick();
  gallery(props);
  assert.equal(effects.at(-1), true);
  gallery({ ...props, eventId: "other-event" });
  assert.equal(effects.at(-1), false);
  gallery({ ...props, eventId: "other-event", instagramUrl: "" });
  assert.equal(effects.at(-1), true);
});

async function galleryFixture(overrides = {}) {
  const original = await sharp({ create: { width: 1000, height: 600, channels: 3, background: "gold" } }).png().toBuffer();
  const state = {
    event: { published: true, status: "published", sections: { gallery: true } },
    photo: { visible: true, downloadEnabled: true, fileName: "Wedding photo.png", storagePath: "events/event1/gallery/media1/photo" },
    session: null,
    admin: false,
    storageReads: 0,
    analytics: [],
    ...overrides,
  };
  const eventRef = {
    async get() { return { data: () => state.event }; },
    collection: name => ({ doc: () => ({ async get() { return name === "integrations" ? { get: key => state.connection?.[key] } : { data: () => state.photo }; } }) }),
  };
  const firebase = { getAdminDb: () => ({ collection: () => ({ doc: () => eventRef }) }), getFirebaseAdminApp: () => ({}) };
  const { GET } = load("app/api/events/[eventId]/gallery/[mediaId]/route.ts", {
    "node:stream": streams,
    "@/lib/events/smugmug": state.adapter || {},
    "node:stream/promises": require("node:stream/promises"),
    sharp,
    "next/server": { after: (callback) => callback() },
    "@/lib/events/gallery-policy": policy,
    "@/lib/events/analytics": { async recordEventAnalytics(...args) { state.analytics.push(args); } },
    "@/lib/rate-limit": { checkRateLimit: () => ({ allowed: true }), getRequestIp: () => "fixture" },
    "firebase-admin/storage": { getStorage: () => ({ bucket: () => ({ file: () => ({
      async getMetadata() { state.storageReads++; return [{ contentType: "image/png" }]; },
      createReadStream() { return streams.Readable.from([original]); },
    }) }) }) },
    "@/lib/admin-auth": { verifyAdminSession: async () => state.session },
    "@/lib/rbac-admin": { async assertAdminRole() { if (!state.admin) throw new Error("Forbidden"); } },
    "@/lib/firebase-admin": firebase,
  });
  return { state, firebase, original, get: (query = "", mediaId = "media1") => GET(new Request(`https://example.test/api/events/event1/gallery/${mediaId}${query}`), { params: Promise.resolve({ eventId: "event1", mediaId }) }) };
}

test("a guest can view and download an enabled photo with no cached response", async () => {
  const { get, state, original } = await galleryFixture();
  const view = await get("?w=320");
  assert.equal(view.status, 200);
  assert.equal(view.headers.get("content-type"), "image/webp");
  assert.equal((await sharp(Buffer.from(await view.arrayBuffer())).metadata()).width, 320);
  const download = await get("?download=1");
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("cache-control"), "private, no-store");
  assert.equal(download.headers.get("content-disposition"), 'attachment; filename="Wedding_photo.png"');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), original);
  assert.deepEqual(state.analytics, [["event1", "photo_download"]]);
});

test("unpublished, hidden, deleted, disabled and cross-event objects are rejected before Storage access", async () => {
  for (const modify of [
    (state) => { state.event.published = false; },
    (state) => { state.event.sections.gallery = false; },
    (state) => { state.photo.visible = false; },
    (state) => { state.photo = undefined; },
    (state) => { state.photo.downloadEnabled = false; },
    (state) => { state.event.media = { galleryDownloadsEnabled: false }; },
    (state) => { state.photo.assetState = "pending"; },
    (state) => { state.photo.assetState = "deleting"; },
    (state) => { state.photo.storagePath = "events/other/gallery/media1/photo"; },
  ]) {
    const { state, get } = await galleryFixture();
    modify(state);
    assert.equal((await get("?download=1")).status, 404);
    assert.equal(state.storageReads, 0);
  }
});

test("draft photo previews require an active admin session and role", async () => {
  const { state, get } = await galleryFixture();
  state.event.published = false;
  assert.equal((await get("?preview=1")).status, 404);
  state.session = { uid: "fixture-user" };
  assert.equal((await get("?preview=1")).status, 404);
  state.admin = true;
  assert.equal((await get("?preview=1")).status, 200);
});

test("gallery refresh stops exposing metadata after unpublishing", async () => {
  const { state, firebase } = await galleryFixture();
  const { GET } = load("app/api/events/[eventId]/gallery/route.ts", {
    "@/lib/firebase-admin": firebase,
    "@/lib/events/gallery-policy": policy,
    "@/lib/events/gallery-order": ordering,
    "@/lib/events/event-server-service": { getVisibleGalleryForEvent: async () => [{ key: "key", photo: { id: "media1", downloadEnabled: true } }] },
    "@/lib/events/gallery-url": {},
  });
  const request = new Request("https://example.test/api/events/event1/gallery");
  const params = Promise.resolve({ eventId: "event1" });
  assert.deepEqual(await (await GET(request, { params })).json(), [{ id: "media1", downloadEnabled: true }]);
  state.event.media = { galleryDownloadsEnabled: false };
  assert.deepEqual(await (await GET(request, { params })).json(), [{ id: "media1", downloadEnabled: false }]);
  state.event.status = "archived";
  assert.equal((await GET(request, { params })).status, 404);
});

test("gallery delivery ignores retired provider fields and does not fall back to token URLs", async () => {
  const { state, get } = await galleryFixture();
  delete state.photo.storagePath;
  state.photo.imageKitPath = "/ramp-studio/events/event1/gallery/media1/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/photo.png";
  state.photo.imageKitFileId = "test-asset";
  state.photo.assetState = "ready";
  state.photo.downloadUrl = "https://retired-provider.example.test/photo";
  assert.equal((await get()).status, 404);
  assert.equal((await get("?download=1")).status, 404);
  assert.equal(state.storageReads, 0);
});

test("public gallery refreshes on return without a polling timer", async () => {
  const updates = [];
  const timers = [];
  const listeners = new Map();
  let photos = [];
  let cleanup;
  const jsx = (type, props) => ({ type, props });
  const document = {
    hidden: false,
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name) => listeners.delete(name),
  };
  const gallery = load("components/events/public/LiveEventGallery.tsx", {
    react: {
      useState: (initial) => [initial, (value) => updates.push(value)],
      useEffect: (effect) => { cleanup = effect(); },
      useSyncExternalStore: () => false,
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "./EventGallery": {},
  }, {
    document, AbortController, AbortSignal,
    setTimeout: (callback) => timers.push(callback),
    clearTimeout() {},
    async fetch(route) {
      assert.equal(route, "/api/events/event1/gallery");
      return Response.json(photos);
    },
  }).default;
  const flush = () => new Promise(setImmediate);
  gallery({ eventId: "event1", instagramUrl: "", lifecycle: {} });
  await flush();
  assert.deepEqual(updates.at(-2), []);
  photos = [{ id: "new-photo" }];
  assert.equal(timers.length, 0);
  document.hidden = true;
  await listeners.get("visibilitychange")();
  assert.equal(timers.length, 0);
  document.hidden = false;
  await listeners.get("visibilitychange")();
  assert.deepEqual(updates.at(-2), photos);
  assert.equal(timers.length, 0);
  cleanup();
  assert.equal(listeners.size, 0);
});

test("public gallery projection omits storage and owner metadata and orders newest photos first", async () => {
  const firebase = { getAdminDb: () => ({ collection: () => ({
    doc: () => ({ collection: () => ({ count: () => ({ get: async () => ({ data: () => ({ count: 3 }) }) }), where: (_key, _operator, visible) => ({
      count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }),
      orderBy() { return this; }, limit(n) { assert.equal(n, 26); return this; },
      async get() {
        assert.equal(visible, true);
        return { docs: [make("previous", 1), make("recent", 2), make("pending", 5, "pending")] };
      },
    }) }) }),
  }) }) };
  function make(id, time, assetState) {
    return { id, data: () => ({
      storagePath: `events/event1/gallery/${id}/photo.png`, eventId: "event1", fileName: "private label",
      assetState, visible: true, downloadEnabled: true, uploadedAt: { toMillis: () => time },
    }) };
  }
  const { getVisibleGalleryForEvent } = load("lib/events/event-server-service.ts", {
    "./gallery-order": ordering,
    "server-only": {}, react: { cache: (fn) => fn }, "@/lib/events/converter": {},
    "@/lib/firebase-admin": firebase, "./gallery-policy": policy,
    "./gallery-url": { getGalleryMediaUrl: (eventId, id) => `/gallery/${eventId}/${id}` },
  });
  const photos = (await getVisibleGalleryForEvent("event1")).map(row => row.photo);
  assert.deepEqual(Array.from(photos, (photo) => photo.id), ["recent", "previous"]);
  assert.deepEqual(Object.keys(photos[0]).sort(), ["altText", "caption", "downloadEnabled", "downloadUrl", "height", "id", "width"]);
});

test("published announcements retain their own projection and do not require photo metadata", async () => {
  let reads = 0;
  const db = { collection: () => ({ doc: () => ({ collection: () => ({ where(key, _operator, value) {
    assert.equal(key, "published");
    assert.equal(value, true);
    return { async get() {
      reads++;
      const content = { title: "Ceremony update", message: "Doors are open.", priority: "important" };
      return { docs: [
        { id: "notice", data: () => ({ ...content, published: true, status: "published" }) },
        { id: "wrong-status", data: () => ({ ...content, published: true, status: "draft" }) },
        { id: "wrong-flag", data: () => ({ ...content, published: false, status: "published" }) },
        { id: "no-status", data: () => ({ ...content, published: true }) },
      ] };
    } };
  } }) }) }) };
  const { getPublishedAnnouncementsForEvent } = load("lib/events/event-server-service.ts", {
    "./gallery-order": ordering,
    "server-only": {}, react: { cache: (fn) => fn }, "@/lib/events/converter": {},
    "@/lib/firebase-admin": { getAdminDb: () => db }, "./gallery-policy": policy, "./gallery-url": {},
  });
  const event = { id: "event1", status: "published", published: true, sections: { announcements: true } };
  assert.equal((await getPublishedAnnouncementsForEvent({ ...event, sections: { announcements: false } })).length, 0);
  assert.equal((await getPublishedAnnouncementsForEvent({ ...event, status: "draft" })).length, 0);
  assert.equal((await getPublishedAnnouncementsForEvent({ ...event, published: false })).length, 0);
  assert.equal(reads, 0);
  const announcements = await getPublishedAnnouncementsForEvent(event);
  assert.equal(announcements.length, 1);
  const [notice] = announcements;
  assert.equal(notice.id, "notice");
  assert.equal(notice.title, "Ceremony update");
  assert.equal(notice.priority, "important");
  assert.deepEqual(Object.keys(notice).sort(), ["id", "message", "priority", "title"]);
});

test("direct SmugMug requests enforce event, album, acknowledgement and original permissions without listing", async () => {
  const provider = smugFixture();
  const { get, state } = await galleryFixture({ adapter: provider.adapter });
  state.event.smugmugConnected = true;
  state.connection = { albumKey: "album", publicLinkAcknowledged: true };
  assert.equal((await get("", "sm.removed")).status, 404);
  assert.equal((await get("?download=1", "sm.removed")).status, 404);
  const view = () => get("", "sm.abc");
  const download = () => get("?download=1", "sm.abc");
  assert.equal((await download()).status, 200);
  state.event.media = { galleryDownloadsEnabled: false };
  assert.equal((await download()).status, 404);
  assert.equal((await view()).status, 200);
  provider.state.hidden = true;
  assert.equal((await view()).status, 404);
  provider.state.hidden = false;
  state.connection.albumKey = "other";
  assert.equal((await view()).status, 404);
  state.connection.albumKey = "album";
  provider.state.denied = true;
  const denied = await view();
  assert.equal(denied.status, 503);
  assert.equal(await denied.text(), "");
  const requests = provider.state.calls.length;
  state.connection.publicLinkAcknowledged = false;
  assert.equal((await view()).status, 404);
  state.connection.publicLinkAcknowledged = true;
  state.event.published = false;
  assert.equal((await view()).status, 404);
  state.event.published = true;
  state.event.sections.gallery = false;
  assert.equal((await view()).status, 404);
  state.event.sections.gallery = true;
  state.event.smugmugConnected = false;
  assert.equal((await view()).status, 404);
  assert.equal(provider.state.calls.length, requests);
});

test("private album requests sign with server credentials and fail closed on incomplete or rejected grants", async () => {
  const env = { SMUGMUG_API_Key: "key-fixture", SMUGMUG_API_Secret: "secret-fixture",
    SMUGMUG_ACCESS_TOKEN: "token-fixture", SMUGMUG_ACCESS_TOKEN_SECRET: "token-secret-fixture" };
  const { adapter, state } = smugFixture(env);
  await adapter.readAlbum("album");
  assert.match(state.lastHeaders.get("Authorization"), /^OAuth /);
  assert.match(state.lastHeaders.get("Authorization"), /oauth_signature_method="HMAC-SHA1"/);
  state.denied = true;
  await assert.rejects(adapter.readAlbum("album"), error => error.code === 401 && !error.message.includes("fixture"));
  delete env.SMUGMUG_ACCESS_TOKEN_SECRET;
  await assert.rejects(adapter.readAlbum("album"), /Incomplete SmugMug OAuth configuration/);
});

test("concurrent previews share only the in-flight size lookup and recheck visibility for every request", async () => {
  const { adapter, state } = smugFixture();
  let release;
  state.sizeGate = new Promise(resolve => { release = resolve; });
  const read = () => adapter.readAlbumPhoto("album", "abc", false, 320, new AbortController().signal);
  const requests = Array.from({ length: 8 }, read);
  await new Promise(setImmediate);
  assert.equal(state.calls.filter(path => path.endsWith("!sizedetails")).length, 1);
  release();
  await Promise.all(requests);
  assert.equal(state.calls.filter(path => path.endsWith("/abc-1")).length, 8);
  await read();
  assert.equal(state.calls.filter(path => path.endsWith("!sizedetails")).length, 2);
  state.hidden = true;
  assert.equal(await read(), null);
});

test("adapter preserves provider backoff without exposing the upstream request", async () => {
  const { adapter, state } = smugFixture();
  state.limited = true;
  const before = Date.now();
  await assert.rejects(adapter.readAlbum("album", true), error =>
    error.code === 429 && error.retryAt >= before + 180000 && !error.message.includes("fixture"));
});
