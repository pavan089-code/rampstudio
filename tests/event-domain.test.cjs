const assert = require("node:assert/strict");
const test = require("node:test");
const { createEmptyEvent, eventConverter, moveItem, validateEvent } = require("./helpers/event-domain.cjs");

test("legacy events retain aliases, section overrides and safe configuration defaults", () => {
  const legacy = { title: "Reception", slug: "reception", coverImage: "/photo.jpg", venue: "Hall",
    mapsUrl: "https://example.com/map", sections: { story: false }, schedule: [{ title: "Dinner" }] };
  const read = eventConverter.fromFirestore({ data: () => legacy });
  assert.equal(read.heroImage, legacy.coverImage);
  assert.equal(read.venueDetails.mapLink, legacy.mapsUrl);
  assert.equal(read.venueDetails.name, legacy.venue);
  assert.equal(read.sections.story, false);
  assert.equal(read.sections.gallery, false);
  assert.equal(read.media.livestreamEnabled, false);
  assert.equal(read.published, false);
  assert.equal(read.schedule[0].endDate, "");
  assert.deepEqual(eventConverter.fromFirestore({ data: () => eventConverter.toFirestore(read) }), read);
});

test("schedule validation catches partial rows and invalid calendar dates", () => {
  const event = createEmptyEvent();
  assert.ok(validateEvent(event).title);
  Object.assign(event, { title: "Reception", slug: "reception" });
  assert.deepEqual(validateEvent(event), {});
  const row = { id: "first", title: "", description: "", date: "", startTime: "", endTime: "23:00", location: "", order: 0 };
  event.schedule = [row];
  assert.ok(validateEvent(event)["schedule.0.title"]);
  Object.assign(row, { title: "Dinner", date: "2028-02-30", endDate: "2028-02-27" });
  assert.ok(validateEvent(event)["schedule.0.date"]);
  assert.ok(validateEvent(event)["schedule.0.endDate"]);
  Object.assign(row, { date: "2028-02-29", endDate: "2028-03-01" });
  assert.deepEqual(validateEvent(event), {});
});

test("builder moves retain stable IDs, assign contiguous order and leave the prior list intact", () => {
  const rows = [{ id: "a", order: 0 }, { id: "b", order: 1 }];
  assert.deepEqual(moveItem(rows, 1, -1), [{ id: "b", order: 0 }, { id: "a", order: 1 }]);
  assert.deepEqual(rows.map(row => row.id), ["a", "b"]);
  assert.equal(moveItem(rows, 0, -1), rows);
});

test("invitation options round-trip while legacy themes keep their original overlay", () => {
  const snapshot = data => eventConverter.fromFirestore({ data: () => data });
  assert.equal(snapshot({ theme: "midnight" }).background, undefined);
  const design = { theme: "jasmine", background: { overlay: 62, position: "right", mobilePosition: "left", animated: false } };
  const saved = snapshot(design);
  assert.deepEqual(snapshot(eventConverter.toFirestore(saved)).background, design.background);
  assert.equal(saved.theme, design.theme);
  assert.deepEqual(snapshot({ background: { overlay: 500, position: "invalid", animated: "true" } }).background,
    { overlay: 100, position: "center", mobilePosition: "center", animated: false });
});

test("each curated design has a unique local WebP within its transfer budget", () => {
  const { EVENT_THEMES } = require("./helpers/event-domain.cjs");
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  assert.equal(new Set(EVENT_THEMES.map(t => t.value)).size, EVENT_THEMES.length);
  for (const theme of EVENT_THEMES.filter(t => t.category !== "Classic")) {
    const asset = readFileSync(join(__dirname, "../public/invitations", theme.value + ".webp"));
    assert.equal(asset.toString("ascii", 8, 12), "WEBP");
    assert.ok(asset.length < 96 * 1024);
  }
});

test("the automatic lifecycle uses the event timezone at both boundaries", () => {
  const { resolveEventLifecycle } = require("./helpers/event-domain.cjs");
  const event = { ...createEmptyEvent(), eventDate: "2030-04-02", eventTime: "09:00",
    eventEndDate: "2030-04-03", eventEndTime: "01:00", timezone: "Asia/Kolkata" };
  for (const [instant, phase] of [
    ["2030-04-02T03:29:59Z", "before"], ["2030-04-02T03:30:00Z", "live"], ["2030-04-02T19:30:00Z", "after"],
  ]) {
    assert.equal(resolveEventLifecycle(event, new Date(instant)).phase, phase);
  }
});

test("unknown, malformed and missing themes resolve to the same design as a new event", () => {
  const { resolveEventTheme, EVENT_THEMES } = require("./helpers/event-domain.cjs");
  for (const value of [undefined, null, {}, "", "unknown extra-class"]) {
    const event = eventConverter.fromFirestore({ data: () => ({ theme: value }) });
    assert.equal(event.theme, createEmptyEvent().theme);
    assert.equal(resolveEventTheme(value).value, event.theme);
    assert.equal(event.background, undefined);
  }
  for (const theme of EVENT_THEMES) assert.equal(resolveEventTheme(theme.value), theme);
});
