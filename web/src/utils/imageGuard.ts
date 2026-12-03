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
    // Decoders use the first acTL, so later ones are ignored.
    if (!frames && isTag(b, i + 4, "acTL") && i + 12 <= b.length) frames = Math.max(1, u32(b, i + 8));
    if (isTag(b, i + 4, "IDAT")) break;
    i += 12 + u32(b, i);
  }
  frames = Math.max(1, frames);
  return { format: "png", width: u32(b, 16), height: u32(b, 20), frames };
};

const jpeg = (b: Uint8Array): ImageInfo | null => {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length; ) {
    // Like libjpeg, skip anything up to the next 0xFF that starts a marker: stray bytes, 0xFF fill and 0xFF00.
    while (i + 9 < b.length && !(b[i] === 0xff && b[i + 1] !== 0x00 && b[i + 1] !== 0xff)) i++;
    if (i + 9 >= b.length) break;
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
const countWebpFrames = (b: Uint8Array): number => {
  let frames = 0;
  for (let i = 12; i + 8 <= b.length; ) {
    if (isTag(b, i, "ANMF")) frames++;
    const size = u32le(b, i + 4);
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

const isGatewayUrl = (url: string) => toGatewayUrl(url) === url;
const isJpegStart = (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8;
const byteLimit = (info: ImageInfo | null, limits: ImageLimits) =>
  info?.format === "svg" ? limits.maxSvgBytes : limits.maxBytes;
const isAcceptable = (info: ImageInfo, limits: ImageLimits, gateway: boolean) =>
  isAllowedSize(info, limits) && (info.format !== "svg" || gateway);

/** Head check: the info, false to reject, or null when undecided (a JPEG's size can sit after large metadata). */
const checkHead = (head: Uint8Array, limits: ImageLimits, gateway: boolean): ImageInfo | null | false => {
  const info = readImageSize(head);
  if (!info) return isJpegStart(head) ? null : false;
  return isAcceptable(info, limits, gateway) ? info : false;
};

type Body = { bytes: Uint8Array; headInfo: ImageInfo | null };

const readCapped = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limits: ImageLimits,
  gateway: boolean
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
      const head = checkHead(concat(chunks, total).subarray(0, limits.headBytes), limits, gateway);
      if (head === false) return null;
      headInfo = head;
    }
    if (total > byteLimit(headInfo, limits)) return null;
  }
};

const SVG_NS = "http://www.w3.org/2000/svg";
const RENDERED_FOREIGN_NS = new Set(["http://www.w3.org/1999/xhtml", "http://www.w3.org/1998/Math/MathML"]);
const PLAIN_SVG_ELEMENTS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "title",
  "desc",
  "metadata",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "style",
]);
const MAX_SVG_ELEMENTS = 2000;
// Bytes of markup that references may draw again, so fan-out to a heavy target is bounded.
const MAX_SVG_REFERENCE_BYTES = 2_000_000;
const MAX_SVG_ASPECT = 50;
const PLAIN_ID = /^[A-Za-z_][\w.-]*$/;
const URL_REFERENCE = /url\(\s*["']?#([^"')\s]*)/gi;

// Escapes, comments (which can split a name), imports, data: URIs, CSS functions that load or indirect, custom
// properties (which could carry a url() away from its element), costly filters and animations, CSS sizing (the root's
// size must come from its attributes), and any url() that is not a #fragment.
const LOADING_CSS = new RegExp(
  [
    String.raw`\\`,
    String.raw`/\*`,
    "@import",
    "@keyframes",
    "data:",
    String.raw`(?:var|env|attr|image|image-set)\s*\(`,
    String.raw`--[\w-]*\s*:`,
    String.raw`(?:filter|animation[\w-]*|width|height)\s*:`,
    String.raw`url\s*\(\s*["']?(?!#)`,
  ].join("|"),
  "i"
);

/** True when CSS or an attribute value can load nothing and costs nothing extra to draw. */
const isInert = (value: string) => !LOADING_CSS.test(value);

/** Ids an element points at through href or url(#id), or null when one is not a plain fragment. */
const referencesOf = (el: Element): string[] | null => {
  const ids: string[] = [];
  for (const attr of Array.from(el.attributes)) {
    if (attr.localName === "filter" || attr.localName.startsWith("animation")) return null;
    if (attr.localName === "href") {
      const id = attr.value.trim();
      if (!id.startsWith("#") || !PLAIN_ID.test(id.slice(1))) return null;
      ids.push(id.slice(1));
    } else if (!isInert(attr.value)) return null;
    else ids.push(...Array.from(attr.value.matchAll(URL_REFERENCE), (m) => m[1]));
  }
  // A style rule can match any element, so its references are refused rather than weighed.
  if (el.localName === "style") {
    const css = el.textContent ?? "";
    if (!isInert(css) || /url\s*\(/i.test(css)) return null;
  }
  return ids.every((id) => PLAIN_ID.test(id)) ? ids : null;
};

/** The root's declared size and aspect ratio, since the page lays the image out at that ratio. */
const hasSaneSize = (root: Element): boolean => {
  const length = (name: string) => {
    const value = root.getAttribute(name)?.trim();
    if (!value || /^\d+(?:\.\d+)?%$/.test(value)) return null;
    // Other units (in, cm, em) scale the number, so only unitless or px lengths are read.
    const match = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(value);
    return match && Number(match[1]) > 0 ? Number(match[1]) : NaN;
  };
  const box = (root.getAttribute("viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const pairs: [number | null, number | null][] = [[length("width"), length("height")]];
  if (box.length === 4) pairs.push([box[2], box[3]]);
  return pairs.every(([w, h]) => {
    if (Number.isNaN(w) || Number.isNaN(h)) return false;
    if ((w ?? 0) > IMAGE_LIMITS.maxSide || (h ?? 0) > IMAGE_LIMITS.maxSide) return false;
    if (w === null || h === null) return true;
    return w > 0 && h > 0 && Math.max(w / h, h / w) <= MAX_SVG_ASPECT;
  });
};

/**
 * An SVG drawn as an image still decodes rasters it embeds, and text scans miss prefixes, escapes and entities. So the
 * parsed tree must hold only plain SVG elements, and every reference must resolve to an element that references
 * nothing itself, so references cannot chain or multiply. Processing instructions other than the XML declaration
 * are refused, since an xml-stylesheet one attaches CSS that no element holds.
 */
const isPlainSvg = (bytes: Uint8Array): boolean => {
  if (typeof DOMParser === "undefined") return false;
  let text: string;
  try {
    // Strict UTF-8, so the browser and this check read the same characters.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  if (/<\?(?!xml\s)/i.test(text) || /<\?xml[^>]*encoding\s*=\s*["'](?!utf-8["'])/i.test(text)) return false;
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const elements = Array.from(doc.getElementsByTagName("*"));
  if (elements.length > MAX_SVG_ELEMENTS || doc.documentElement?.localName !== "svg") return false;
  if (doc.getElementsByTagName("parsererror").length > 0) return false;
  if (!hasSaneSize(doc.documentElement)) return false;
  const referencing = new Set<Element>();
  const references: string[] = [];
  for (const el of elements) {
    if (RENDERED_FOREIGN_NS.has(el.namespaceURI ?? "")) return false;
    if (el.namespaceURI === SVG_NS && !PLAIN_SVG_ELEMENTS.has(el.localName)) return false;
    const ids = referencesOf(el);
    if (!ids) return false;
    if (ids.length > 0) referencing.add(el);
    references.push(...ids);
  }
  const markupBytes = (el: Element) =>
    32 + Array.from(el.attributes).reduce((n, a) => n + a.name.length + a.value.length, 0);
  const targetBytes = new Map<string, number>();
  let cost = 0;
  for (const id of references) {
    let bytes = targetBytes.get(id);
    if (bytes === undefined) {
      const target = doc.getElementById(id);
      if (!target) return false;
      const subtree = [target, ...Array.from(target.getElementsByTagName("*"))];
      if (subtree.some((el) => referencing.has(el))) return false;
      bytes = subtree.reduce(
        (n, el) => n + markupBytes(el) + (el.childElementCount ? 0 : (el.textContent?.length ?? 0)),
        0
      );
      targetBytes.set(id, bytes);
    }
    cost += bytes;
    if (cost > MAX_SVG_REFERENCE_BYTES) return false;
  }
  return true;
};

const checkBody = ({ bytes, headInfo }: Body, limits: ImageLimits, gateway: boolean): ImageInfo | null => {
  const info = readImageSize(bytes);
  if (!info || (headInfo && info.format !== headInfo.format)) return null;
  if (!isAcceptable(info, limits, gateway) || bytes.length > byteLimit(info, limits)) return null;
  return info.format !== "svg" || isPlainSvg(bytes) ? info : null;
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
  if (!(await acquireCheck(signal))) return null;
  const timeout = withTimeout(signal);
  try {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: timeout.signal });
    if (!response.ok || !response.body) return null;
    reader = response.body.getReader();
    const body = await readCapped(reader, limits, gateway);
    if (!body) return null;
    reader = null;
    const info = checkBody(body, limits, gateway);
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

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,([a-z0-9+/=\s]+)$/i;

const decodeBase64 = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.codePointAt(i) ?? 0;
  return bytes;
};

/** Returns a base64 `data:image/...` URI whose decoded bytes pass the checks, else null. SVG is refused. */
export const checkDataImage = (value: unknown, limits: ImageLimits = IMAGE_LIMITS): string | null => {
  if (typeof value !== "string" || value.length > limits.maxBytes * 1.4) return null;
  const match = DATA_IMAGE.exec(value.trim());
  if (!match || match[1].toLowerCase() === "svg+xml") return null;
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(match[2].replace(/\s/g, ""));
  } catch {
    return null;
  }
  if (bytes.length > limits.maxBytes) return null;
  const info = readImageSize(bytes);
  return info && info.format !== "svg" && isAllowedSize(info, limits) ? match[0] : null;
};
