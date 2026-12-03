/** HTTP content codings the gateway can store for verified blobs. */
export type ContentCoding = "br" | "gzip";

/** Server preference when a client weights codings equally. */
export const CONTENT_CODINGS: readonly ContentCoding[] = ["br", "gzip"];

/** File suffix for each stored coding. */
export const CODING_SUFFIX: Record<ContentCoding, string> = {
  br: "br",
  gzip: "gz",
};

/** Smallest blob worth compressing; headers outweigh the savings below this. */
export const MIN_COMPRESSIBLE_SIZE = 256;

/**
 * Codings the client accepts (RFC 9110 §12.5.3), best first: highest q-value,
 * then server preference. `x-gzip` is an alias for gzip; `*` covers codings the
 * header does not list; q=0 refuses a coding.
 */
export function acceptedCodings(header: string | null): ContentCoding[] {
  if (!header) return [];
  const weights = new Map<string, number>();
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.split(";");
    let name = rawName.trim().toLowerCase();
    if (!name) continue;
    if (name === "x-gzip") name = "gzip";
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split("=").map((s) => s.trim());
      if (key.toLowerCase() !== "q") continue;
      const parsed = /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(value ?? "")
        ? Number(value)
        : 0;
      q = parsed;
    }
    weights.set(name, Math.max(weights.get(name) ?? 0, q));
  }
  const wildcard = weights.get("*");
  return CONTENT_CODINGS
    .map((coding, index) => ({
      coding,
      index,
      q: weights.get(coding) ?? wildcard ?? 0,
    }))
    .filter((entry) => entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)
    .map((entry) => entry.coding);
}

const COMPRESSIBLE_APPLICATION = new Set([
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/json",
  "application/manifest+json",
  "application/ld+json",
  "application/geo+json",
  "application/xml",
  "application/xhtml+xml",
  "application/rss+xml",
  "application/atom+xml",
  "application/wasm",
  "application/x-font-ttf",
  "application/x-font-otf",
  "application/vnd.ms-fontobject",
  "application/x-sh",
  "application/x-tar",
  "application/toml",
  "application/yaml",
  "application/graphql",
  "application/webmanifest",
]);

const COMPRESSIBLE_OTHER = new Set([
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/bmp",
  "font/ttf",
  "font/otf",
  "font/collection",
]);

/**
 * True for media types that usually shrink under gzip or Brotli. Already
 * compressed formats (images, video, audio, woff2, archives) are excluded.
 */
export function isCompressibleType(contentType: string | undefined | null) {
  if (!contentType) return false;
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (type.startsWith("text/")) return true;
  if (COMPRESSIBLE_APPLICATION.has(type) || COMPRESSIBLE_OTHER.has(type)) {
    return true;
  }
  return type.endsWith("+json") || type.endsWith("+xml");
}
