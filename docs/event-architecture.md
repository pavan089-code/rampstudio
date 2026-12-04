# Event configuration

`events/{eventId}` owns the configuration edited by the Event Builder. The document ID is stable across title and slug edits. Both admin routes use the same builder, converter, validation and write service.

| Area | Stored fields and behavior |
| --- | --- |
| General | Title, slug, event type, event dates and times, timezone, status and published flag. The short description uses `presentation.subtitle`. |
| Invitation and story | `presentation` contains the introduction, headline, message, story and call-to-action copy. Theme, hero image and cover video keep their existing keys. |
| Hosts and family | Ordered `hosts` entries identify a person or family group by name, role, description and optional image. |
| Schedule | Ordered `schedule` entries describe event functions. IDs survive reordering. Dates are local calendar dates and times are local to the event timezone. An optional `endDate` extends a function across calendar days. An absent or empty end date keeps the existing single-date display. |
| Venue | `venueDetails` carries the name, address, city, map link and note. Reads still accept the original venue and map fields. |
| Public sections | `sections` holds visibility switches. The public renderer combines these with publication, content, media and lifecycle conditions. |
| Media | `media` owns gallery settings, downloads, livestream configuration and highlight video settings. |
| Lifecycle | `lifecycle.mode` selects automatic timing or a before, live or after override. Function dates do not change the whole-event lifecycle. |

## Reads and writes

Both the admin and public services normalize Firestore data before use. Missing configuration receives defaults in memory. Existing documents can be edited directly without a backfill. Saving an event writes its normalized configuration and preserves the creation timestamp and unrelated top-level fields.

The public slug route requires both published status and public visibility and excludes events being deleted. The existing ID-based redirect resolves the saved slug. Admin creation and editing retain the existing slug availability check. Concurrent claims to the same new slug would require a separate reservation design.

## Collections and growth

Gallery items and announcements already live in event subcollections. Provider connections remain separate from guest-facing configuration. Existing aggregate analytics stay at `eventAnalytics/{eventId}`. Future per-record analytics could use `events/{eventId}/analytics/{recordId}` after its own access and retention review. Future invitation recipients or message deliveries can reference the stable event ID without expanding the event document.

Hosts and schedule items are small editorial lists saved together with the configuration. Gallery media, announcement history and analytics records have independent lifetimes and stay outside those lists.

## Invitation designs

The existing `theme` key selects the design. The original three values stay available. The curated designs pair an original local WebP ornament with a surface color and a matching text and overlay palette. Hero photography and video retain their original fields and precedence. The optional `background` map stores overlay strength, separate mobile and desktop photo positions, and the motion preference. Missing settings preserve the classic hero treatment for legacy documents. Only the atmospheric cinematic designs offer motion, and the browser's reduced-motion preference takes precedence.

The builder previews the same hero component as the public slug route. Browsing a candidate leaves the form's selected theme in place until the editor chooses **Use this design**. The existing **Save event** action persists the selection and options with the rest of the event.
