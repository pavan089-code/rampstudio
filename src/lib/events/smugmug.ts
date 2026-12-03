import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { smugMugGet } from "./smugmug-http";

const origin = "https://api.smugmug.com";
export const albumPageSize = 50;
export function validSmugKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{1,64}$/.test(value);
}

interface Album { AlbumKey: string; Name: string; AllowDownloads?: boolean; ImagesLastUpdated?: string; LastUpdated?: string }
interface Photo {
  ImageKey: string; Hidden: boolean; IsVideo: boolean; Protected?: boolean;
  OriginalWidth: number; OriginalHeight: number; Caption?: string; Title?: string;
  Date?: string; FileName?: string; Uris?: { ImageSizeDetails?: { Uri?: string } };
}
interface ProviderResponse {
  Album?: Album; AlbumImage?: Photo | Photo[];
  Pages?: { Total: number; Start?: number; Count?: number };
  ImageSizeDetails?: Record<string, { Url?: string; Width?: number }>;
}

function credentials(url: URL, api: boolean) {
  const key = process.env.SMUGMUG_API_Key || process.env.SMUGMUG_API_KEY;
  const token = process.env.SMUGMUG_ACCESS_TOKEN;
  const tokenSecret = process.env.SMUGMUG_ACCESS_TOKEN_SECRET;
  const secret = process.env.SMUGMUG_API_Secret || process.env.SMUGMUG_API_SECRET;
  if (!key) throw new Error("Missing SmugMug API key");
  const headers = new Headers();
  if (api) headers.set("Accept", "application/json");
  if (!token && !tokenSecret) {
    if (api) url.searchParams.set("APIKey", key);
    return headers;
  }
  if (!token || !tokenSecret || !secret) throw new Error("Incomplete SmugMug OAuth configuration");
  const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const fields = {
    oauth_consumer_key: key, oauth_token: token, oauth_signature_method: "HMAC-SHA1",
    oauth_nonce: randomUUID(), oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_version: "1.0",
  };
  const parameters = [...url.searchParams, ...Object.entries(fields)]
    .map(([k, v]) => [encode(k), encode(v)])
    .sort(([a, av], [b, bv]) => a === b ? (av < bv ? -1 : Number(av > bv)) : (a < b ? -1 : 1))
    .map(pair => pair.join("=")).join("&");
  const signature = createHmac("sha1", encode(secret) + "&" + encode(tokenSecret))
    .update(["GET", url.origin + url.pathname, parameters].map(encode).join("&")).digest("base64");
  headers.set("Authorization", "OAuth " + Object.entries({ ...fields, oauth_signature: signature })
    .map(([k,v]) => k + '="' + encode(v) + '"').join(", "));
  return headers;
}

async function api(path: string, canonicalPhoto = false, syncRequest = false, signal = AbortSignal.timeout(8000)): Promise<ProviderResponse> {
  const url = new URL(origin + path);
  const response = await smugMugGet(url, credentials(url, true), signal);
  if (canonicalPhoto && [301, 302, 307, 308].includes(response.status)) {
    const target = new URL(response.headers.get("Location") || "", url);
    if (target.origin !== origin || !target.pathname.startsWith(path + "-") ||
        !/^\d+$/.test(target.pathname.slice(path.length + 1))) throw new Error("Unexpected photo redirect");
    return api(target.pathname, false, syncRequest, signal);
  }
  if (response.status === 429 || (response.ok && response.headers.get("x-ratelimit-remaining") === "0" && syncRequest)) {
    const retryAt = Math.max(Date.now() + 60000, Date.now() + Number(response.headers.get("retry-after") || 0) * 1000,
      Number(response.headers.get("x-ratelimit-reset") || 0) * 1000);
    await response.body?.cancel();
    throw Object.assign(new Error("SmugMug rate limit"), { code: 429, retryAt: Number.isFinite(retryAt) ? retryAt : Date.now() + 60000 });
  }
  if (!response.ok) throw Object.assign(new Error("SmugMug request failed"), { code: response.status });
  const json = await response.json();
  if (json.Code !== 200 || !json.Response) throw new Error("Invalid SmugMug response");
  return json.Response;
}

export async function readAlbum(key: string, syncRequest = false) {
  if (!validSmugKey(key)) throw new Error("Invalid album key");
  const { Album } = await api("/api/v2/album/" + key, false, syncRequest);
  if (Album?.AlbumKey !== key) throw new Error("Album mismatch");
  return Album;
}

function visible(photo: Photo) {
  return validSmugKey(photo.ImageKey) && photo.Hidden === false && photo.IsVideo === false;
}

export async function readAlbumPage(album: Album, start: number) {
  const key = album.AlbumKey;
  if (!validSmugKey(key)) throw new Error("Invalid album key");
  const result = await api(`/api/v2/album/${key}!images?start=${start}&count=${albumPageSize}`, false, true);
  const total = result.Pages?.Total;
  if (!Number.isSafeInteger(total) || total < 0 || (!Array.isArray(result.AlbumImage) && (total !== 0 || result.AlbumImage != null))) {
    throw Object.assign(new Error("Invalid album listing"), { code: 400 });
  }
  const rows = Array.isArray(result.AlbumImage) ? result.AlbumImage : [];
  if ((result.Pages.Start !== undefined && result.Pages.Start !== start) ||
      (result.Pages.Count !== undefined && result.Pages.Count !== rows.length) ||
      (start <= total && rows.length === 0)) throw Object.assign(new Error("Incomplete album page"), { code: 400 });
  if (rows.length > albumPageSize || start - 1 + rows.length > total || rows.some(row => !validSmugKey(row?.ImageKey))) {
    throw Object.assign(new Error("Unverified album page"), { code: 400 });
  }
  const photos = rows.filter(visible).map(photo => ({
    sourceId: photo.ImageKey, uploadedMs: photo.Date && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(photo.Date)
      ? Date.parse(photo.Date) || 0 : 0, caption: photo.Caption || "", altText: photo.Title || "",
    width: Number(photo.OriginalWidth) || 0, height: Number(photo.OriginalHeight) || 0,
    downloadEnabled: album.AllowDownloads === true && photo.Protected !== true,
  }));
  const unavailable = rows.filter(photo => validSmugKey(photo.ImageKey) && !visible(photo)).map(photo => photo.ImageKey);
  return { photos, unavailable, total, next: start + rows.length <= total ? start + rows.length : 0 };
}

// Page totals and modification timestamps are not a provider snapshot. Only an
// explicit absence at this album's membership endpoint authorizes deletion.
export async function absentFromAlbum(key: string, image: string) {
  if (!validSmugKey(key) || !validSmugKey(image)) return false;
  try {
    await api(`/api/v2/album/${key}/image/${image}`, true, true);
    return false;
  } catch (error) {
    if ((error as { code?: number }).code === 404) return true;
    throw error;
  }
}

// Coalesce overlapping size lookups after each request has passed its own live
// membership, visibility and download checks. Never keep a resolved URL or image body.
const pendingSizes = new Map<string, Promise<ProviderResponse>>();
function readSizes(path: string) {
  const pending = pendingSizes.get(path);
  if (pending) return pending;
  if (pendingSizes.size >= 256) return api(path);
  const request = api(path).finally(() => pendingSizes.delete(path));
  pendingSizes.set(path, request);
  return request;
}

export async function readAlbumPhoto(key: string, imageKey: string, download: boolean, width: number, signal: AbortSignal) {
  if (!validSmugKey(key) || !validSmugKey(imageKey)) return null;
  const result = await api(`/api/v2/album/${key}/image/${imageKey}`, true);
  const photo = result.AlbumImage;
  if (!photo || Array.isArray(photo) || photo.ImageKey !== imageKey || !visible(photo)) return null;
  if (download && (photo.Protected === true || (await readAlbum(key)).AllowDownloads !== true)) return null;
  const path = photo.Uris?.ImageSizeDetails?.Uri;
  if (!path || !new RegExp(`^/api/v2/(?:album/${key}/)?image/${imageKey}(?:-[0-9]+)?!sizedetails$`).test(path)) return null;
  const sizes = (await readSizes(path)).ImageSizeDetails;
  if (!sizes) return null;
  const previews = ["Small", "Medium", "Large", "XLarge", "X2Large", "X3Large"]
    .map(size => sizes["ImageSize" + size]).filter(size => size?.Url);
  const size = download ? sizes.ImageSizeOriginal : previews.find(size => Number(size.Width) >= width) || previews.at(-1);
  if (!size?.Url) return null;
  const url = new URL(size.Url);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".smugmug.com") || url.port || url.username || url.password) return null;
  const response = await smugMugGet(url, credentials(url, false), AbortSignal.any([signal, AbortSignal.timeout(60000)]));
  if (!response.ok) throw Object.assign(new Error("SmugMug image unavailable"), { code: response.status });
  const contentType = response.headers.get("content-type")?.split(";")[0];
  if (!response.body || !contentType || !["image/jpeg", "image/webp", "image/png", "image/avif", "image/gif"].includes(contentType)) {
    await response.body?.cancel();
    return null;
  }
  return { body: response.body, contentType, fileName: photo.FileName || "photo" };
}
