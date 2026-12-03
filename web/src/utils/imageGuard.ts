import { IPFS_GATEWAY } from "consts/index";

export const IMAGE_LIMITS = {
  maxSide: 8192,
  maxPixels: 50_000_000,
  maxBytes: 20_000_000,
  maxSvgBytes: 1_000_000,
  headBytes: 65_536,
};

export type ImageLimits = typeof IMAGE_LIMITS;

export interface ImageInfo {
  format: "png" | "jpeg" | "gif" | "webp" | "svg";
  width: number;
  height: number;
  frames: number;
}

const GATEWAY_ORIGIN = new URL(IPFS_GATEWAY).origin;
const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,})$/;

/** Returns `<gateway>/ipfs/<cid>[/path]` for IPFS references, or null for anything else. */
export const toGatewayUrl = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length === 0) return null;
  let path = value.trim();
  if (path.startsWith("ipfs://")) path = "/ipfs/" + path.slice(7);
  else if (path.startsWith("ipfs/")) path = "/" + path;
  else if (/^https:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  const match = /^\/ipfs\/([^/?#]+)(\/[^?#]*)?$/.exec(path);
  if (!match || !CID.test(match[1])) return null;
  const url = new URL(path, GATEWAY_ORIGIN);
  return url.origin === GATEWAY_ORIGIN && url.pathname.startsWith(`/ipfs/${match[1]}`) ? url.href : null;
};

const u32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...Array.from(b.subarray(i, i + n)));

const png = (b: Uint8Array): ImageInfo | null => {
  if (b.length < 24 || u32(b, 0) !== 0x89504e47 || ascii(b, 12, 4) !== "IHDR") return null;
  let frames = 1;
  for (let i = 8; i + 8 <= b.length; ) {
    const len = u32(b, i);
    const type = ascii(b, i + 4, 4);
    if (type === "acTL" && i + 12 <= b.length) frames = Math.max(1, u32(b, i + 8));
    if (type === "IDAT") break;
    i += 12 + len;
  }
  return { format: "png", width: u32(b, 16), height: u32(b, 20), frames };
};

const jpeg = (b: Uint8Array): ImageInfo | null => {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      i += 2;
      continue;
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { format: "jpeg", height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8], frames: 1 };
    }
    i += 2 + len;
  }
  return null;
};

// Counts image descriptors by walking GIF blocks; a byte scan miscounts because 0x2C occurs inside LZW data.
const gif = (b: Uint8Array): ImageInfo | null => {
  if (b.length < 13 || !ascii(b, 0, 6).startsWith("GIF8")) return null;
  const skipSubBlocks = (start: number) => {
    let i = start;
    while (i < b.length && b[i] !== 0) i += b[i] + 1;
    return i + 1;
  };
  let i = 13 + (b[10] & 0x80 ? 3 << ((b[10] & 7) + 1) : 0);
  let frames = 0;
  while (i < b.length) {
    const block = b[i];
    if (block === 0x2c) {
      if (i + 10 > b.length) break;
      frames++;
      const packed = b[i + 9];
      i = skipSubBlocks(i + 11 + (packed & 0x80 ? 3 << ((packed & 7) + 1) : 0));
    } else if (block === 0x21) i = skipSubBlocks(i + 2);
    else break;
  }
  return { format: "gif", width: u16le(b, 6), height: u16le(b, 8), frames: Math.max(1, frames) };
};

const webp = (b: Uint8Array): ImageInfo | null => {
  if (b.length < 30 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
  const kind = ascii(b, 12, 4);
  if (kind === "VP8X") return { format: "webp", width: u24le(b, 24) + 1, height: u24le(b, 27) + 1, frames: 1 };
  if (kind === "VP8L") {
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, frames: 1 };
  }
  if (kind === "VP8 ")
    return { format: "webp", width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff, frames: 1 };
  return null;
};

const svg = (b: Uint8Array): ImageInfo | null => {
  const text = new TextDecoder().decode(b.subarray(0, 512)).trimStart().toLowerCase();
  return text.startsWith("<svg") || (text.startsWith("<?xml") && text.includes("<svg"))
    ? { format: "svg", width: 0, height: 0, frames: 1 }
    : null;
};

/** Reads format and declared size from the first bytes of an image file. */
export const readImageSize = (bytes: Uint8Array): ImageInfo | null =>
  png(bytes) ?? jpeg(bytes) ?? gif(bytes) ?? webp(bytes) ?? svg(bytes);

export const isAllowedSize = (info: ImageInfo | null, limits: ImageLimits = IMAGE_LIMITS): boolean => {
  if (!info) return false;
  if (info.format === "svg") return true;
  const { width, height, frames } = info;
  return (
    width > 0 &&
    height > 0 &&
    width <= limits.maxSide &&
    height <= limits.maxSide &&
    width * height * frames <= limits.maxPixels
  );
};

const concat = (chunks: Uint8Array[], total: number) => {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
};

const isGatewayUrl = (url: string) => url.startsWith(`${GATEWAY_ORIGIN}/ipfs/`);

/**
 * Returns an `<img src>` for an https image within the limits, or null. One plain GET, since Range is not
 * CORS-safelisted on every host. A gateway URL is returned as is: its content is fixed by the CID. Other hosts get a
 * blob: copy, never SVG: a blob: SVG runs script on the app's origin.
 */
export const loadCheckedImage = async (
  url: string | null,
  { limits = IMAGE_LIMITS, signal }: { limits?: ImageLimits; signal?: AbortSignal } = {}
): Promise<string | null> => {
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) return null;
  const gateway = isGatewayUrl(url);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal });
    if (!response.ok || !response.body) return null;
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let info: ImageInfo | null = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (!info && total >= limits.headBytes) {
        info = readImageSize(concat(chunks, total).subarray(0, limits.headBytes));
        if (!info || !isAllowedSize(info, limits) || (info.format === "svg" && !gateway)) return null;
      }
      if (total > (info?.format === "svg" ? limits.maxSvgBytes : limits.maxBytes)) return null;
    }
    reader = null;
    const bytes = concat(chunks, total);
    const checked = readImageSize(bytes);
    if (!checked || (info && checked.format !== info.format) || !isAllowedSize(checked, limits)) return null;
    if (checked.format === "svg" && (!gateway || total > limits.maxSvgBytes)) return null;
    if (gateway) return url;
    return URL.createObjectURL(new Blob([bytes], { type: `image/${checked.format}` }));
  } catch {
    return null;
  } finally {
    reader?.cancel().catch(() => {});
  }
};

const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,([a-z0-9+/=\s]+)$/i;

/** Returns a base64 `data:image/...` URI when its decoded bytes pass the size checks, else null. */
export const checkDataImage = (value: unknown, limits: ImageLimits = IMAGE_LIMITS): string | null => {
  const match = typeof value === "string" ? DATA_IMAGE.exec(value.trim()) : null;
  if (!match) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(match[2].replace(/\s/g, "")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  const info = readImageSize(bytes);
  if (!info || !isAllowedSize(info, limits)) return null;
  if (info.format === "svg" && bytes.length > limits.maxSvgBytes) return null;
  return match[0];
};
