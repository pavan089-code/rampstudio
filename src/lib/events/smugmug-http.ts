import "server-only";
import { get } from "node:https";
import { Readable } from "node:stream";

// Keep signed URLs, API keys and OAuth headers out of Next.js fetch diagnostics.
// HTTPS GET does not follow redirects. Only the adapter can authorize another hop.
export function smugMugGet(url: URL, headers: Headers, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = get(url, { headers: Object.fromEntries(headers), signal }, upstream => {
      const status = upstream.statusCode ?? 502;
      const resultHeaders = new Headers();
      for (const key of ["content-type", "location", "retry-after", "x-ratelimit-reset", "x-ratelimit-remaining"]) {
        const value = upstream.headers[key];
        if (typeof value === "string") resultHeaders.set(key, value);
      }
      if (status !== 200) {
        upstream.destroy();
        resolve(new Response(null, { status, headers: resultHeaders }));
        return;
      }
      resolve(new Response(Readable.toWeb(upstream) as ReadableStream<Uint8Array>, { status, headers: resultHeaders }));
    });
    request.on("error", () => reject(new Error("SmugMug connection unavailable")));
  });
}
