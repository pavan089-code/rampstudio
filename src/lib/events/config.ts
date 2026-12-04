import type {
  EventInput,
  InvitationBackground,
  EventLifecycleConfig,
  EventMediaConfig,
  EventPresentation,
  EventSectionConfig,
  EventVenueDetails,
} from "@/types/event";

export const EVENT_TYPES = [
  "Wedding",
  "Engagement",
  "Reception",
  "Anniversary",
  "Birthday",
  "Corporate Event",
  "Other",
] as const;

export const EVENT_THEMES = [
  { value: "cinematic-gold", label: "Cinematic Gold", category: "Classic", color: "#16120f" },
  { value: "midnight", label: "Midnight", category: "Classic", color: "#07090d" },
  { value: "classic-ivory", label: "Classic Ivory", category: "Classic", color: "#17130e" },
  { value: "mandala", label: "Gilded mandala", category: "Traditional", color: "#291611" },
  { value: "temple", label: "Temple silk", category: "Traditional", color: "#1f2721" },
  { value: "rose", label: "Rose stationery", category: "Floral", color: "#f4e3de" },
  { value: "jasmine", label: "Jasmine garland", category: "Floral", color: "#ece6d6" },
  { value: "embers", label: "Amber hour", category: "Cinematic", color: "#20140e" },
  { value: "moonlight", label: "Blue hour", category: "Cinematic", color: "#0e1727" },
  { value: "linen", label: "Folded linen", category: "Modern", color: "#eee5d6" },
  { value: "arc", label: "Architect’s arch", category: "Modern", color: "#ded3c1" },
] as const;

export function resolveEventTheme(value: unknown) {
  return EVENT_THEMES.find(theme => theme.value === value) ?? EVENT_THEMES[0];
}

export function normalizeBackground(value: unknown): InvitationBackground {
  const data = value && typeof value === "object" ? value as Partial<InvitationBackground> : {};
  const position = (p: unknown) => p === "left" || p === "right" ? p : "center";
  return {
    overlay: typeof data.overlay === "number" && Number.isFinite(data.overlay) ? Math.max(0, Math.min(100, data.overlay)) : 45,
    position: position(data.position),
    mobilePosition: position(data.mobilePosition ?? data.position),
    animated: data.animated === true,
  };
}

export const EVENT_STATUS_OPTIONS = [
  { value: "draft", label: "Draft" },
  { value: "published", label: "Published" },
  { value: "archived", label: "Archived" },
] as const;

export const EVENT_SECTION_OPTIONS = [
  { key: "countdown", label: "Countdown" },
  { key: "hosts", label: "Hosts / People" },
  { key: "story", label: "Story" },
  { key: "schedule", label: "Schedule" },
  { key: "venue", label: "Venue" },
  { key: "sharing", label: "Sharing" },
  { key: "gallery", label: "Gallery" },
  { key: "livestream", label: "Livestream" },
  { key: "announcements", label: "Announcements" },
  { key: "highlights", label: "Highlights" },
] as const;

export const EVENT_TIMEZONES = [
  "Asia/Kolkata",
  "UTC",
  "America/New_York",
  "Europe/London",
  "Asia/Dubai",
] as const;

export const EVENT_LIFECYCLE_MODES = [
  { value: "auto", label: "Automatic" },
  { value: "before", label: "Force Before Event" },
  { value: "live", label: "Force Live / Event Day" },
  { value: "after", label: "Force After Event" },
] as const;

export const EVENT_GALLERY_STATUS_OPTIONS = [
  { value: "disabled", label: "Disabled" },
  { value: "coming-soon", label: "Coming soon" },
  { value: "available", label: "Available" },
] as const;

export const EVENT_LIVESTREAM_PROVIDER_OPTIONS = [
  { value: "youtube", label: "YouTube" },
] as const;

export const EVENT_LIVESTREAM_STATUS_OPTIONS = [
  { value: "scheduled", label: "Scheduled" },
  { value: "live", label: "Live / available" },
  { value: "ended", label: "Ended" },
] as const;

export const EVENT_ANNOUNCEMENT_PRIORITY_OPTIONS = [
  { value: "normal", label: "Normal" },
  { value: "important", label: "Important" },
  { value: "urgent", label: "Urgent" },
] as const;

export const DEFAULT_EVENT_PRESENTATION: EventPresentation = {
  eyebrow: "",
  headline: "",
  subtitle: "",
  message: "",
  story: "",
  primaryCtaLabel: "",
};

export const DEFAULT_EVENT_SECTIONS: EventSectionConfig = {
  countdown: true,
  hosts: false,
  story: true,
  schedule: false,
  venue: true,
  sharing: true,
  gallery: false,
  livestream: false,
  announcements: false,
  highlights: false,
};

export const DEFAULT_EVENT_VENUE_DETAILS: EventVenueDetails = {
  name: "",
  address: "",
  city: "",
  mapLink: "",
  note: "",
};

export const DEFAULT_EVENT_LIFECYCLE: EventLifecycleConfig = {
  mode: "auto",
  timezone: "Asia/Kolkata",
  startDateTime: "",
  endDateTime: "",
};

export const DEFAULT_EVENT_MEDIA: EventMediaConfig = {
  galleryEnabled: false,
  galleryStatus: "disabled",
  galleryCoverImage: "",
  galleryDownloadsEnabled: true,
  instagramPromotionEnabled: false,
  instagramProfileUrl: "",
  livestreamEnabled: false,
  livestreamProvider: "youtube",
  livestreamUrl: "",
  livestreamLabel: "",
  livestreamTitle: "",
  livestreamDescription: "",
  livestreamStartDateTime: "",
  livestreamEndDateTime: "",
  livestreamStatus: "scheduled",
  livestreamFallbackMessage: "",
  livestreamReplayEnabled: true,
  highlightsEnabled: false,
  highlightVideoUrl: "",
};

export function createEmptyEvent(): EventInput {
  return {
    title: "",
    slug: "",
    eventType: "Wedding",
    status: "draft",
    eventDate: "",
    eventTime: "",
    eventEndDate: "",
    eventEndTime: "",
    timezone: "Asia/Kolkata",
    venue: "",
    mapLink: "",
    theme: EVENT_THEMES[0].value,
    published: false,
    heroImage: "",
    coverVideo: "",
    presentation: { ...DEFAULT_EVENT_PRESENTATION },
    hosts: [],
    schedule: [],
    venueDetails: { ...DEFAULT_EVENT_VENUE_DETAILS },
    sections: { ...DEFAULT_EVENT_SECTIONS },
    lifecycle: { ...DEFAULT_EVENT_LIFECYCLE },
    media: { ...DEFAULT_EVENT_MEDIA },
    metaTitle: "",
    metaDescription: "",
    ogImage: "",
  };
}
