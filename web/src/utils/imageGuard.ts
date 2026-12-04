import { IPFS_GATEWAY } from "consts/index";

export const IMAGE_LIMITS = {
  maxSide: 8192,
  maxPixels: 50_000_000,
  maxBytes: 20_000_000,
  // Some decoders do per-frame work that grows faster than linearly, so frames are capped on their own too.
  maxFrames: 1000,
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
  if (path.startsWith("ipfs://")) path = "/ipfs/" + path.slice(7).replace(/[?#].*$/, "");
  else if (path.startsWith("ipfs/")) path = "/" + path;
  else if (/^https:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  // The legacy double prefix that older NFT collections use.
  if (path.startsWith("/ipfs/ipfs/")) path = path.slice(5);
  // An encoded slash or backslash could be decoded by a server into a different path.
  if (/%(?:2f|5c)/i.test(path)) return null;
  const match = /^\/ipfs\/([^/?#]+)(\/[^?#]*)?$/.exec(path);
  if (!match || !CID.test(match[1])) return null;
  const url = new URL(path, GATEWAY_ORIGIN);
  const segments = url.pathname.split("/");
  return url.origin === GATEWAY_ORIGIN && segments[1] === "ipfs" && segments[2] === match[1] ? url.href : null;
};

const u32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u32le = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCodePoint(...Array.from(b.subarray(i, i + n)));
/** Compares four bytes with an ASCII tag without allocating, since chunk walks can run over megabytes. */
const isTag = (b: Uint8Array, i: number, tag: string) =>
  b[i] === tag.codePointAt(0) &&
  b[i + 1] === tag.codePointAt(1) &&
  b[i + 2] === tag.codePointAt(2) &&
  b[i + 3] === tag.codePointAt(3);

const png = (b: Uint8Array): ImageInfo | null => {
  if (b.length < 24 || u32(b, 0) !== 0x89504e47 || ascii(b, 12, 4) !== "IHDR") return null;
  let frames = 0;
  for (let i = 8; i + 8 <= b.length; ) {
    // Decoders skip an invalid acTL (bad length, zero frames or bad CRC) and use the next one, so a PNG must have
    // at most one acTL, and it must be well formed.
    if (isTag(b, i + 4, "acTL")) {
      if (frames || i + 12 > b.length || u32(b, i) !== 8 || u32(b, i + 8) === 0) return null;
      frames = u32(b, i + 8);
    }
    if (isTag(b, i + 4, "IDAT")) break;
    i += 12 + u32(b, i);
  }
  frames = Math.max(1, frames);
  return { format: "png", width: u32(b, 16), height: u32(b, 20), frames };
};

const isJpegFrameHeader = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/**
 * Walks JPEG markers the way libjpeg does: bytes up to the next 0xFF that starts a marker are skipped (stray bytes,
 * 0xFF fill, 0xFF00), SOI, TEM and RSTn stand alone, and EOI ends the walk. `visit` returns false to stop. Returns
 * false for a segment length below 2, which decoders reject. Both the size reader and the structure check use it, so
 * they always see the same segments.
 */
const walkJpeg = (b: Uint8Array, visit: (marker: number, at: number) => boolean): boolean => {
  for (let i = 2; i + 3 < b.length; ) {
    if (b[i] !== 0xff || b[i + 1] === 0x00 || b[i + 1] === 0xff) {
      i++;
      continue;
    }
    const m = b[i + 1];
    if (m === 0xd9 || !visit(m, i)) return true;
    // Reserved markers: inside a restart interval, decoders resync past them without reading a length.
    if (m >= 0x02 && m <= 0xbf) return false;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = (b[i + 2] << 8) | b[i + 3];
    if (length < 2) return false;
    i += 2 + length;
  }
  return true;
};

const jpeg = (b: Uint8Array): ImageInfo | null => {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let info: ImageInfo | null = null;
  const wellFormed = walkJpeg(b, (m, i) => {
    if (!isJpegFrameHeader(m)) return true;
    if (i + 9 <= b.length) {
      info = { format: "jpeg", height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8], frames: 1 };
    }
    return false;
  });
  return wellFormed ? info : null;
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
  let width = u16le(b, 6);
  let height = u16le(b, 8);
  while (i < b.length) {
    const block = b[i];
    if (block === 0x2c) {
      if (i + 10 > b.length) break;
      frames++;
      // Decoders grow the canvas to fit a frame larger than the logical screen.
      width = Math.max(width, u16le(b, i + 1) + u16le(b, i + 5));
      height = Math.max(height, u16le(b, i + 3) + u16le(b, i + 7));
      const packed = b[i + 9];
      i = skipSubBlocks(i + 11 + (packed & 0x80 ? 3 << ((packed & 7) + 1) : 0));
    } else if (block === 0x21) {
      // Decoders read a graphic control extension as 4 bytes whatever its length byte says.
      if (b[i + 1] === 0xf9 && b[i + 2] !== 4) return null;
      // Some decoders read a looping application block's data as at least 3 bytes, so only the standard shape passes.
      if (b[i + 1] === 0xff && (b[i + 2] !== 11 || (i + 14 < b.length && b[i + 14] !== 3 && b[i + 14] !== 0)))
        return null;
      i = skipSubBlocks(i + 2);
    } else break;
  }
  return { format: "gif", width, height, frames: Math.max(1, frames) };
};

const webp = (b: Uint8Array): ImageInfo | null => {
  if (b.length < 30 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
  const kind = ascii(b, 12, 4);
  if (kind === "VP8X") {
    const frames = b[20] & 0x02 ? countWebpFrames(b) : 1;
    return { format: "webp", width: u24le(b, 24) + 1, height: u24le(b, 27) + 1, frames };
  }
  if (kind === "VP8L") {
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, frames: 1 };
  }
  if (kind === "VP8 ")
    return { format: "webp", width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff, frames: 1 };
  return null;
};

// Animated WebP stores one ANMF chunk per frame.
/**
 * libwebp reads an ANMF only up to its image sub-chunk and parses what follows as more top-level chunks. So a frame
 * must be an optional ALPH then one VP8 or VP8L sub-chunk that ends exactly at the ANMF's declared end, leaving no room
 * for hidden frames.
 */
const isPlainWebpFrame = (b: Uint8Array, start: number, end: number): boolean => {
  let j = start;
  if (j + 8 <= end && isTag(b, j, "ALPH")) {
    const size = u32le(b, j + 4);
    j += 8 + size + (size & 1);
  }
  if (j + 8 > end || !(isTag(b, j, "VP8 ") || isTag(b, j, "VP8L"))) return false;
  const size = u32le(b, j + 4);
  const imageEnd = j + 8 + size;
  return imageEnd === end || imageEnd + (size & 1) === end;
};

/** `complete` is false for the head check, which may cut the last frame; the full body must have no cut frame. */
const countWebpFrames = (b: Uint8Array, complete = false): number => {
  let frames = 0;
  for (let i = 12; i + 8 <= b.length; ) {
    const size = u32le(b, i + 4);
    if (isTag(b, i, "ANMF")) {
      frames++;
      const cut = i + 8 + size > b.length;
      if (cut ? complete : !isPlainWebpFrame(b, i + 8 + 16, i + 8 + size)) return Infinity;
    }
    i += 8 + size + (size & 1);
  }
  return Math.max(1, frames);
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
  // SVG is refused: no header check can bound what it draws or embeds.
  if (info.format === "svg") return false;
  const { width, height, frames } = info;
  return (
    width > 0 &&
    height > 0 &&
    width <= limits.maxSide &&
    height <= limits.maxSide &&
    frames <= limits.maxFrames &&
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

const isGatewayUrl = (url: string) => toGatewayUrl(url) === url;
const isJpegStart = (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8;

/** Head check: the info, false to reject, or null when undecided (a JPEG's size can sit after large metadata). */
const checkHead = (head: Uint8Array, limits: ImageLimits): ImageInfo | null | false => {
  const info = readImageSize(head);
  if (!info) return isJpegStart(head) ? null : false;
  return isAllowedSize(info, limits) ? info : false;
};

type Body = { bytes: Uint8Array; headInfo: ImageInfo | null };

const readCapped = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limits: ImageLimits
): Promise<Body | null> => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let headInfo: ImageInfo | null = null;
  let headDone = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { bytes: concat(chunks, total), headInfo };
    chunks.push(value);
    total += value.length;
    if (!headDone && total >= limits.headBytes) {
      headDone = true;
      const head = checkHead(concat(chunks, total).subarray(0, limits.headBytes), limits);
      if (head === false) return null;
      headInfo = head;
    }
    if (total > limits.maxBytes) return null;
  }
};

const MAX_JPEG_SCANS = 32;

/**
 * True when a JPEG has exactly one frame header and at most MAX_JPEG_SCANS scans. Decoders differ on which of several
 * frame headers they use, and each progressive scan is another full pass over the image.
 */
const isPlainJpeg = (b: Uint8Array): boolean => {
  let frames = 0;
  let scans = 0;
  const wellFormed = walkJpeg(b, (m) => {
    if (isJpegFrameHeader(m)) frames++;
    if (m === 0xda) scans++;
    return frames <= 1 && scans <= MAX_JPEG_SCANS;
  });
  return wellFormed && frames === 1 && scans <= MAX_JPEG_SCANS;
};

const checkBody = ({ bytes, headInfo }: Body, limits: ImageLimits): ImageInfo | null => {
  const info = readImageSize(bytes);
  if (!info || (headInfo && info.format !== headInfo.format)) return null;
  if (info.format === "webp" && countWebpFrames(bytes, true) === Infinity) return null;
  if (!isAllowedSize(info, limits) || bytes.length > limits.maxBytes) return null;
  return info.format !== "jpeg" || isPlainJpeg(bytes) ? info : null;
};

const FETCH_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_CHECKS = 4;

let runningChecks = 0;
const waitingChecks: (() => void)[] = [];

/** Caps parallel checks, since each one can hold up to maxBytes in memory. Resolves false if aborted while waiting. */
const acquireCheck = (signal?: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);
    if (runningChecks < MAX_CONCURRENT_CHECKS) {
      runningChecks++;
      return resolve(true);
    }
    const start = () => {
      signal?.removeEventListener("abort", cancel);
      runningChecks++;
      resolve(true);
    };
    const cancel = () => {
      const index = waitingChecks.indexOf(start);
      if (index >= 0) waitingChecks.splice(index, 1);
      resolve(false);
    };
    waitingChecks.push(start);
    signal?.addEventListener("abort", cancel, { once: true });
  });
const releaseCheck = () => {
  runningChecks--;
  waitingChecks.shift()?.();
};

/** Aborts when the caller's signal aborts or after FETCH_TIMEOUT_MS, so a stalled host cannot hold a check open. */
const withTimeout = (signal?: AbortSignal) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", () => controller.abort(), { once: true });
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
};

/**
 * Returns an `<img src>` for an https raster image within the limits, or null. One plain GET, since Range is not
 * CORS-safelisted on every host. A gateway URL is returned as is: its content is fixed by the CID. Other hosts get a
 * blob: copy of the checked bytes.
 */
export const loadCheckedImage = async (
  url: string | null,
  { limits = IMAGE_LIMITS, signal }: { limits?: ImageLimits; signal?: AbortSignal } = {}
): Promise<string | null> => {
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) return null;
  const gateway = isGatewayUrl(url);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  if (!(await acquireCheck(signal))) return null;
  const timeout = withTimeout(signal);
  try {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: timeout.signal });
    if (!response.ok || !response.body) {
      response.body?.cancel().catch(() => {});
      return null;
    }
    reader = response.body.getReader();
    const body = await readCapped(reader, limits);
    if (!body) return null;
    reader = null;
    const info = checkBody(body, limits);
    if (!info) return null;
    return gateway ? url : URL.createObjectURL(new Blob([body.bytes], { type: `image/${info.format}` }));
  } catch {
    return null;
  } finally {
    releaseCheck();
    timeout.clear();
    reader?.cancel().catch(() => {});
  }
};

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,([a-z0-9+/=\s]+)$/i;

const decodeBase64 = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.codePointAt(i) ?? 0;
  return bytes;
};

/** Returns a base64 `data:image/...` URI whose decoded bytes pass the checks, else null. */
export const checkDataImage = (value: unknown, limits: ImageLimits = IMAGE_LIMITS): string | null => {
  if (typeof value !== "string" || value.length > limits.maxBytes * 1.4) return null;
  const match = DATA_IMAGE.exec(value.trim());
  if (!match) return null;
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(match[2].replace(/\s/g, ""));
  } catch {
    return null;
  }
  return checkBody({ bytes, headInfo: null }, limits) ? match[0] : null;
};
