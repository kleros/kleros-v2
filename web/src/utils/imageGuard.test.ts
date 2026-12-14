// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { getIpfsUrl } from "./getIpfsUrl";
import {
  checkDataImage,
  IMAGE_LIMITS,
  isAllowedSize,
  loadCheckedImage,
  readImageSize,
  toGatewayUrl,
} from "./imageGuard";

const GATEWAY = "https://cdn.kleros.link";
const isGateway = (url: unknown) => new URL(String(url)).origin === GATEWAY;
const CIDV0 = "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";
const CIDV1 = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

const pngHeader = (width: number, height: number, frames?: number) => {
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  const chunk = (type: string, data: Uint8Array) => {
    const c = new Uint8Array(12 + data.length);
    new DataView(c.buffer).setUint32(0, data.length);
    c.set(
      [...type].map((ch) => ch.charCodeAt(0)),
      4
    );
    c.set(data, 8);
    return c;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr.set([8, 2, 0, 0, 0], 8);
  parts.push(chunk("IHDR", ihdr));
  if (frames) {
    const a = new Uint8Array(8);
    new DataView(a.buffer).setUint32(0, frames);
    parts.push(chunk("acTL", a));
  }
  parts.push(chunk("IDAT", new Uint8Array(4)));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const padded = (head: Uint8Array, size: number) => {
  const out = new Uint8Array(size);
  out.set(head);
  return out;
};
const jpegHeader = (w: number, h: number) => {
  const soiApp0 = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0];
  const sof0 = [0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0];
  return Uint8Array.from([...soiApp0, ...sof0]);
};
const gifHeader = (w: number, h: number) =>
  Uint8Array.from([71, 73, 70, 56, 57, 97, w & 255, w >> 8, h & 255, h >> 8, 0, 0, 0, 0x2c]);
// A static or animated GIF whose LZW data is full of 0x2C bytes.
const gifFile = (w: number, h: number, frameCount: number, dataBytes = 60_000) => {
  const out = [71, 73, 70, 56, 57, 97, w & 255, w >> 8, h & 255, h >> 8, 0x80, 0, 0, ...new Array(6).fill(0)];
  for (let f = 0; f < frameCount; f++) {
    out.push(0x21, 0xf9, 4, 0, 0, 0, 0, 0);
    out.push(0x2c, 0, 0, 0, 0, w & 255, w >> 8, h & 255, h >> 8, 0, 2);
    for (let left = Math.floor(dataBytes / frameCount); left > 0; left -= 255) {
      const n = Math.min(255, left);
      out.push(n, ...new Array(n).fill(0x2c));
    }
    out.push(0);
  }
  out.push(0x3b);
  return Uint8Array.from(out);
};

describe("toGatewayUrl", () => {
  it.each([
    [`/ipfs/${CIDV0}/logo.png`, `${GATEWAY}/ipfs/${CIDV0}/logo.png`],
    [`ipfs://${CIDV0}`, `${GATEWAY}/ipfs/${CIDV0}`],
    [`ipfs/${CIDV1}`, `${GATEWAY}/ipfs/${CIDV1}`],
    [`https://ipfs.io/ipfs/${CIDV0}/a.png`, `${GATEWAY}/ipfs/${CIDV0}/a.png`],
    [`ipfs://ipfs/${CIDV0}`, `${GATEWAY}/ipfs/${CIDV0}`],
    [`ipfs://${CIDV0}?filename=a.png`, `${GATEWAY}/ipfs/${CIDV0}`],
  ])("maps %s to the gateway", (input, expected) => {
    expect(toGatewayUrl(input)).toBe(expected);
    expect(getIpfsUrl(input)).toBe(expected);
  });

  it.each([
    ".evil.example/x.png",
    "@evil.example/x.png",
    "https://evil.example/x.png",
    "//evil.example/x",
    "javascript:alert(1)",
    "data:text/html,x",
    "/ipfs/short/x",
    `/ipfs/${CIDV0}/../../x`,
    `/ipfs/${CIDV0}/../${CIDV0}XX`,
    `/ipfs/${CIDV0}/../../ipns/${CIDV0}`,
    `/ipfs/${CIDV0}/a..%2F..%2Fx`,
    `/ipfs/${CIDV0}@evil.example`,
    `https://cdn.kleros.link@evil.example/ipfs/${CIDV0}`,
    `https://user:secret@ipfs.io/ipfs/${CIDV0}/a.png`,
    `https://:secret@cdn.kleros.link/ipfs/${CIDV0}`,
    `/ipfs/${CIDV0}?x=1`,
    "",
    undefined,
    "https://evil.example/not-ipfs/x",
  ])("rejects %s", (input) => {
    expect(toGatewayUrl(input)).toBeNull();
  });
});

describe("toGatewayUrl on stored values of any size", () => {
  const helpers = [
    ["toGatewayUrl", toGatewayUrl],
    ["getIpfsUrl", getIpfsUrl],
  ] as const;

  it.each(helpers)("%s cuts a query made of many question marks in linear time", (_name, helper) => {
    const started = performance.now();
    expect(helper("ipfs://" + "?".repeat(200_000) + "\nx")).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it.each(helpers)("%s cuts a long query and still maps the CID", (_name, helper) => {
    expect(helper(`ipfs://${CIDV0}?${"a".repeat(200_000)}`)).toBe(`${GATEWAY}/ipfs/${CIDV0}`);
    expect(helper(`ipfs://${CIDV0}#${"a".repeat(200_000)}\nx`)).toBe(`${GATEWAY}/ipfs/${CIDV0}`);
  });

  it.each(helpers)("%s returns null for a 6,000,000 character CID without throwing", (_name, helper) => {
    expect(helper(`ipfs://b${"a".repeat(6_000_000)}`)).toBeNull();
  });

  it.each(helpers)("%s bounds the CID to 200 characters", (_name, helper) => {
    expect(helper(`ipfs://b${"a".repeat(199)}`)).not.toBeNull();
    expect(helper(`ipfs://b${"a".repeat(200)}`)).toBeNull();
  });

  it.each(helpers)("%s returns null when URL throws on a long input", (_name, helper) => {
    const RealURL = URL;
    vi.stubGlobal(
      "URL",
      class extends RealURL {
        constructor(input: string | URL, base?: string | URL) {
          if (String(input).length > 1000) throw new TypeError("Invalid URL");
          super(input, base);
        }
      }
    );
    try {
      expect(helper(`ipfs://${CIDV0}/${"a".repeat(2000)}`)).toBeNull();
      expect(helper(`https://other.example/ipfs/${CIDV0}/${"a".repeat(2000)}`)).toBeNull();
    } finally {
      vi.stubGlobal("URL", RealURL);
    }
  });
});

describe("IMAGE_LIMITS", () => {
  it("pins the agreed limits", () => {
    expect(IMAGE_LIMITS).toEqual({
      maxSide: 8192,
      maxPixels: 50_000_000,
      maxBytes: 20_000_000,
      maxFrames: 1000,
      headBytes: 65_536,
    });
  });
});

describe("readImageSize and isAllowedSize", () => {
  it("allows images within the limits", () => {
    expect(isAllowedSize(readImageSize(pngHeader(512, 512)))).toBe(true);
    expect(isAllowedSize(readImageSize(jpegHeader(800, 600)))).toBe(true);
    expect(isAllowedSize(readImageSize(gifHeader(400, 300)))).toBe(true);
    expect(isAllowedSize(readImageSize(pngHeader(6000, 4000)))).toBe(true);
  });

  it("counts GIF frames by block, not by 0x2C bytes in the image data", () => {
    expect(readImageSize(gifFile(400, 300, 1))?.frames).toBe(1);
    expect(isAllowedSize(readImageSize(gifFile(400, 300, 1)))).toBe(true);
    expect(readImageSize(gifFile(400, 300, 12, 12_000))?.frames).toBe(12);
    expect(isAllowedSize(readImageSize(gifFile(2000, 2000, 20, 20_000)))).toBe(false);
  });

  it("rejects oversized, many-frame and non-image input", () => {
    expect(isAllowedSize(readImageSize(pngHeader(60000, 60000)))).toBe(false);
    expect(isAllowedSize(readImageSize(pngHeader(9000, 10)))).toBe(false);
    expect(isAllowedSize(readImageSize(pngHeader(1000, 1000, 500)))).toBe(false);
    expect(isAllowedSize(readImageSize(pngHeader(8000, 8000)))).toBe(false);
    expect(isAllowedSize(readImageSize(jpegHeader(60000, 60000)))).toBe(false);
    expect(isAllowedSize(readImageSize(new TextEncoder().encode("<!doctype html><script>x</script>")))).toBe(false);
  });
});

const concatParts = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

// Animated WebP: VP8X with the animation flag, then one ANMF chunk per frame.
const webpAnimated = (w: number, h: number, frames: number) => {
  const chunk = (type: string, size: number) => {
    const c = new Uint8Array(8 + size);
    c.set([...type].map((x) => x.charCodeAt(0)));
    new DataView(c.buffer).setUint32(4, size, true);
    return c;
  };
  const vp8x = chunk("VP8X", 10);
  vp8x[8] = 0x02;
  vp8x.set(
    [(w - 1) & 255, ((w - 1) >> 8) & 255, (w - 1) >> 16, (h - 1) & 255, ((h - 1) >> 8) & 255, (h - 1) >> 16],
    12
  );
  // Each frame: a 16-byte ANMF header, then a VP8L sub-chunk (5 bytes, padded to 6) ending at the frame's end.
  const frame = () => {
    const anmf = chunk("ANMF", 16 + 14);
    anmf.set(
      [..."VP8L"].map((x) => x.charCodeAt(0)),
      24
    );
    new DataView(anmf.buffer).setUint32(28, 5, true);
    anmf[32] = 0x2f;
    return anmf;
  };
  const body = concatParts([vp8x, ...Array.from({ length: frames }, frame)]);
  const head = new Uint8Array(12);
  head.set([..."RIFF"].map((x) => x.charCodeAt(0)));
  new DataView(head.buffer).setUint32(4, 4 + body.length, true);
  head.set(
    [..."WEBP"].map((x) => x.charCodeAt(0)),
    8
  );
  return concatParts([head, body]);
};

// A JPEG with 120 KB of APP1 metadata before its size, as phones write.
const jpegWithMetadata = (w: number, h: number) => {
  const app = (n: number) => {
    const a = new Uint8Array(4 + n);
    a.set([0xff, 0xe1, (n + 2) >> 8, (n + 2) & 255]);
    return a;
  };
  const sof = Uint8Array.from([0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0]);
  return concatParts([Uint8Array.from([0xff, 0xd8]), app(60_000), app(60_000), sof, new Uint8Array(1000)]);
};

describe("decoder quirks", () => {
  it("sizes a GIF by its largest frame, not only the logical screen", () => {
    const gif = Uint8Array.from([
      ...[71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0, 0, 0],
      ...[0x2c, 0, 0, 0, 0, 20000 & 255, 20000 >> 8, 20000 & 255, 20000 >> 8, 0, 2, 2, 0x44, 1, 0, 0x3b],
    ]);
    expect(readImageSize(gif)).toMatchObject({ width: 20000, height: 20000 });
    expect(isAllowedSize(readImageSize(gif))).toBe(false);
  });

  it("rejects a GIF whose graphic control extension is not 4 bytes", () => {
    const gif = Uint8Array.from([
      ...[71, 73, 70, 56, 57, 97, 10, 0, 10, 0, 0, 0, 0],
      ...[0x21, 0xf9, 1, 0, 0, 0x2c, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 2, 0x44, 1, 0, 0x3b],
    ]);
    expect(readImageSize(gif)).toBeNull();
  });

  it("sizes a GIF frame by its offset plus its size", () => {
    const gif = Uint8Array.from([
      ...[71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0, 0, 0],
      ...[0x2c, 9000 & 255, 9000 >> 8, 0, 0, 10, 0, 10, 0, 0, 2, 2, 0x44, 1, 0, 0x3b],
    ]);
    expect(readImageSize(gif)).toMatchObject({ width: 9010, height: 10 });
    expect(isAllowedSize(readImageSize(gif))).toBe(false);
  });

  it("rejects a GIF application block of a non-standard shape", () => {
    const netscape = [..."NETSCAPE2.0"].map((c) => c.charCodeAt(0));
    const gif = (subLength: number) =>
      Uint8Array.from([
        ...[71, 73, 70, 56, 57, 97, 10, 0, 10, 0, 0, 0, 0],
        ...[0x21, 0xff, 11, ...netscape, subLength, ...new Array(subLength).fill(1), 0],
        ...[0x2c, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 2, 0x44, 1, 0, 0x3b],
      ]);
    expect(readImageSize(gif(3))).not.toBeNull();
    expect(readImageSize(gif(1))).toBeNull();
  });

  it("rejects a GIF looping block with more than one sub-block", () => {
    const netscape = [..."NETSCAPE2.0"].map((c) => c.charCodeAt(0));
    const gif = Uint8Array.from([
      ...[71, 73, 70, 56, 57, 97, 10, 0, 10, 0, 0, 0, 0],
      ...[0x21, 0xff, 11, ...netscape, 3, 1, 0, 0, 1, 2, 0],
      ...[0x2c, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 2, 0x44, 1, 0, 0x3b],
    ]);
    expect(readImageSize(gif)).toBeNull();
  });

  it("rejects a PNG that reaches IEND without IDAT, and keeps one whose IDAT is past the bytes read", () => {
    const chunk = (type: string, length: number) => {
      const c = new Uint8Array(12 + length);
      new DataView(c.buffer).setUint32(0, length);
      c.set(
        [...type].map((x) => x.charCodeAt(0)),
        4
      );
      return c;
    };
    const header = pngHeader(100, 100).subarray(0, 33);
    expect(readImageSize(concatParts([header, chunk("IEND", 0)]))).toBeNull();
    expect(readImageSize(concatParts([header, chunk("tEXt", 100_000).subarray(0, 1_000)]))).not.toBeNull();
  });

  it("rejects an APNG whose first acTL is invalid", () => {
    const actl = (frames: number) => {
      const c = new Uint8Array(20);
      new DataView(c.buffer).setUint32(0, 8);
      c.set(
        [..."acTL"].map((x) => x.charCodeAt(0)),
        4
      );
      new DataView(c.buffer).setUint32(8, frames);
      return c;
    };
    const base = pngHeader(100, 100);
    const apng = concatParts([base.subarray(0, 33), actl(0), actl(500), base.subarray(33)]);
    expect(readImageSize(apng)).toBeNull();
  });

  it("rejects an APNG with a second acTL or a first acTL of the wrong length", () => {
    const chunk = (length: number, frames: number) => {
      const c = new Uint8Array(12 + length);
      new DataView(c.buffer).setUint32(0, length);
      c.set(
        [..."acTL"].map((x) => x.charCodeAt(0)),
        4
      );
      new DataView(c.buffer).setUint32(8, frames);
      return c;
    };
    const base = pngHeader(100, 100);
    const withChunks = (...chunks: Uint8Array[]) => concatParts([base.subarray(0, 33), ...chunks, base.subarray(33)]);
    expect(readImageSize(withChunks(chunk(8, 2)))?.frames).toBe(2);
    expect(readImageSize(withChunks(chunk(8, 1), chunk(8, 500)))).toBeNull();
    expect(readImageSize(withChunks(chunk(12, 1)))).toBeNull();
  });

  it("reads static lossless and lossy WebP sizes", () => {
    const riff = (kind: string, payload: number[]) => {
      const body = Uint8Array.from([...[...kind].map((c) => c.charCodeAt(0)), payload.length, 0, 0, 0, ...payload]);
      const head = new Uint8Array(12);
      head.set([..."RIFF"].map((c) => c.charCodeAt(0)));
      new DataView(head.buffer).setUint32(4, 4 + body.length, true);
      head.set(
        [..."WEBP"].map((c) => c.charCodeAt(0)),
        8
      );
      return concatParts([head, body, new Uint8Array(16)]);
    };
    // VP8L: signature 0x2f, then 14-bit width-1 and height-1.
    const w = 16000 - 1;
    const h = 2 - 1;
    const bits = w | (h << 14);
    const lossless = riff("VP8L", [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >> 24) & 255]);
    expect(readImageSize(lossless)).toMatchObject({ width: 16000, height: 2 });
    // VP8: frame tag, start code, then 14-bit width and height.
    const lossy = riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, 16000 & 255, 16000 >> 8, 2, 0]);
    expect(readImageSize(lossy)).toMatchObject({ width: 16000, height: 2 });
  });

  it("skips JPEG bytes up to the next marker, as libjpeg does", () => {
    const sof = (w: number, h: number) => [0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0];
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0x00, 0x12, 0x34, ...sof(60000, 60000)]);
    expect(readImageSize(jpeg)).toMatchObject({ width: 60000, height: 60000 });
  });

  it("skips JPEG 0xFF fill bytes before a marker", () => {
    const sof = (w: number, h: number) => [0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0];
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xff, 0xff, ...sof(60000, 60000)]);
    expect(readImageSize(jpeg)).toMatchObject({ width: 60000, height: 60000 });
  });
});

const sof = (w: number, h: number) => [0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0];
const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34];
const jpegFile = (parts: number[][]) => Uint8Array.from([0xff, 0xd8, ...parts.flat(), 0xff, 0xd9]);

describe("JPEG structure", () => {
  it("accepts one frame header with a few scans", () => {
    expect(
      checkDataImage(`data:image/jpeg;base64,${Buffer.from(jpegFile([sof(64, 64), sos, sos])).toString("base64")}`)
    ).not.toBeNull();
  });

  it("refuses a second frame header, which some decoders use instead of the first", () => {
    const file = jpegFile([sof(8, 8), sos, sof(60000, 60000), sos]);
    expect(checkDataImage(`data:image/jpeg;base64,${Buffer.from(file).toString("base64")}`)).toBeNull();
  });

  it("treats SOI and RST as standalone markers when counting frame headers", () => {
    const file = jpegFile([sof(8, 8), [0xff, 0xd8], sof(60000, 60000), sos]);
    expect(checkDataImage(`data:image/jpeg;base64,${Buffer.from(file).toString("base64")}`)).toBeNull();
  });

  it("treats TEM and RST as standalone markers", () => {
    expect(readImageSize(jpegFile([[0xff, 0x01], [0xff, 0xd3], sof(64, 48), sos]))).toMatchObject({
      width: 64,
      height: 48,
    });
  });

  it("refuses reserved markers, which decoders skip without reading a length", () => {
    // The marker's length covers the 40 scans after it, so only the reserved-marker rule can catch them.
    const file = jpegFile([
      sof(64, 64),
      sos,
      [0xff, 0x02, (2 + 40 * 12) >> 8, (2 + 40 * 12) & 255],
      ...new Array(40).fill(sos),
    ]);
    expect(checkDataImage(`data:image/jpeg;base64,${Buffer.from(file).toString("base64")}`)).toBeNull();
  });

  it("refuses a segment length below 2", () => {
    const file = jpegFile([[0xff, 0xe0, 0, 1], sof(64, 64), sos]);
    expect(readImageSize(file)).toBeNull();
  });

  it("refuses more than 32 scans, each a full decode pass", () => {
    const file = jpegFile([sof(64, 64), ...new Array(33).fill(sos)]);
    expect(checkDataImage(`data:image/jpeg;base64,${Buffer.from(file).toString("base64")}`)).toBeNull();
  });
});

describe("JPEG second images", () => {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const check = (bytes: Uint8Array) => checkDataImage(`data:image/jpeg;base64,${b64(bytes)}`);
  const image = (w: number, h: number, scans = 1) => jpegFile([sof(w, h), ...new Array(scans).fill(sos)]);
  const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => Array.from(p)));

  const mpf = (
    first: Uint8Array,
    extras: Uint8Array[],
    { offsets, tags = 1, count = extras.length + 1 }: { offsets?: number[]; tags?: number; count?: number } = {}
  ) => {
    const entryBytes = 16 * count;
    const ifdSize = 2 + 12 * (1 + tags) + 4;
    const length = 2 + 4 + 8 + ifdSize + entryBytes;
    const base = 10;
    const positions: number[] = [];
    let at = first.length + 2 + length;
    for (const e of extras) {
      positions.push(at);
      at += e.length;
    }
    const out: number[] = [0xff, 0xe2, length >> 8, length & 255, 0x4d, 0x50, 0x46, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8];
    const w16 = (v: number) => out.push(v >> 8, v & 255);
    const w32 = (v: number) => out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
    w16(1 + tags);
    w16(0xb001);
    w16(4);
    w32(1);
    w32(count);
    const entriesAt = 8 + 2 + 12 * (1 + tags) + 4;
    for (let t = 0; t < tags; t++) {
      w16(0xb002);
      w16(7);
      w32(entryBytes);
      w32(entriesAt);
    }
    w32(0);
    for (let k = 0; k < count; k++) {
      w32(0x20000);
      w32(0);
      const own = k === 0 ? 0 : (offsets?.[k - 1] ?? (positions[k - 1] ?? 0) - base);
      w32(own);
      w16(0);
      w16(0);
    }
    return join(first.subarray(0, 2), Uint8Array.from(out), first.subarray(2), ...extras);
  };

  it("refuses a 16x16 JPEG followed by a 30000x30000 JPEG", () => {
    expect(check(join(image(16, 16), image(30000, 30000)))).toBeNull();
  });

  it("counts a JPEG stored inside a segment of an appended image", () => {
    const inner = Array.from(image(30000, 30000));
    const segment = [0xff, 0xef, (inner.length + 2) >> 8, (inner.length + 2) & 255, ...inner];
    expect(check(join(image(640, 480), jpegFile([segment, sof(16, 16), sos])))).toBeNull();
    expect(check(join(image(640, 480), jpegFile([[0xff, 0xef, 0, 4, 1, 2], sof(16, 16), sos])))).not.toBeNull();
  });

  it("accepts a 4000x3000 photo with a 1000x750 gain map, appended or listed in an MPF index", () => {
    const photo = image(4000, 3000);
    const gain = image(1000, 750);
    expect(check(join(photo, gain))).not.toBeNull();
    expect(check(mpf(photo, [gain]))).not.toBeNull();
  });

  it("refuses when the images together exceed the pixel budget", () => {
    expect(check(join(image(7000, 6000), image(3000, 3000)))).toBeNull();
    expect(check(mpf(image(7000, 6000), [image(3000, 3000)]))).toBeNull();
  });

  it("refuses an MPF index with 5 entries and more than 4 stored images", () => {
    const small = image(16, 16);
    expect(check(mpf(small, [small, small, small, small]))).toBeNull();
    expect(check(mpf(small, [small, small, small]))).not.toBeNull();
    expect(check(join(small, small, small, small, small))).toBeNull();
    expect(check(join(small, small, small, small))).not.toBeNull();
  });

  it("counts an appended image whose SOI is followed by bytes before its first marker", () => {
    const withJunk = Uint8Array.from([0xff, 0xd8, 0x00, 0x12, ...image(30000, 30000).subarray(2)]);
    expect(check(join(image(16, 16), withJunk))).toBeNull();
    const smallWithJunk = Uint8Array.from([0xff, 0xd8, 0x00, 0x12, ...image(16, 16).subarray(2)]);
    expect(check(join(image(16, 16), smallWithJunk))).not.toBeNull();
  });

  it("refuses an extra image that does not parse, instead of skipping it", () => {
    expect(check(join(image(16, 16), Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 0, 0])))).toBeNull();
    expect(check(join(image(16, 16), Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])))).toBeNull();
  });

  it("applies the plain-JPEG and side checks to extra images", () => {
    const extraTwoFrames = jpegFile([sof(8, 8), sos, sof(60000, 60000), sos]);
    expect(check(join(image(16, 16), extraTwoFrames))).toBeNull();
    expect(check(join(image(16, 16), image(16, 16, 33)))).toBeNull();
    expect(check(join(image(16, 16), image(9000, 10)))).toBeNull();
    expect(check(join(image(16, 16), image(0, 10)))).toBeNull();
  });

  it("counts an image an MPF entry points to inside the first image", () => {
    const big = image(30000, 30000);
    const payload = Array.from(big);
    const first = jpegFile([
      [0xff, 0xfe, (payload.length + 2) >> 8, (payload.length + 2) & 255, ...payload],
      sof(16, 16),
      sos,
    ]);
    expect(check(first)).not.toBeNull();
    const probe = mpf(first, [], { count: 2, offsets: [1] });
    const embedded = probe.findIndex((_, i) => i > 2 && big.every((v, k) => probe[i + k] === v));
    expect(embedded).toBeGreaterThan(0);
    expect(check(mpf(first, [], { count: 2, offsets: [embedded - 10] }))).toBeNull();
  });

  it("refuses an MPF entry with a zero or out-of-range offset", () => {
    const small = image(16, 16);
    expect(check(mpf(small, [small], { offsets: [0] }))).toBeNull();
    expect(check(mpf(small, [small], { offsets: [5_000_000] }))).toBeNull();
    expect(check(mpf(small, [small], { offsets: [20] }))).toBeNull();
  });

  it("refuses a second MPF entry tag", () => {
    const small = image(16, 16);
    expect(check(mpf(small, [small], { tags: 2 }))).toBeNull();
  });

  it("counts an MPF image that is also found after the first EOI once", () => {
    const small = image(16, 16);
    expect(check(mpf(small, [small, small, small]))).not.toBeNull();
  });

  const mpfSegment = [0xff, 0xe2, 0, 6, 0x4d, 0x50, 0x46, 0];
  const repeatedMpf = (count: number) => {
    const segments = new Uint8Array(count * mpfSegment.length);
    for (let k = 0; k < count; k++) segments.set(mpfSegment, k * mpfSegment.length);
    return join(Uint8Array.from([0xff, 0xd8]), segments, image(64, 64).subarray(2));
  };

  it("refuses an image with two MPF segments", () => {
    expect(check(jpegFile([mpfSegment, mpfSegment, sof(64, 64), sos]))).toBeNull();
  });

  it("refuses an image with many repeated MPF segments", () => {
    expect(check(repeatedMpf(100_000))).toBeNull();
  });

  it("refuses an appended image with two MPF segments", () => {
    expect(check(join(image(16, 16), repeatedMpf(2)))).toBeNull();
    expect(check(join(image(16, 16), repeatedMpf(1)))).not.toBeNull();
  });
});

describe("animated WebP", () => {
  it("caps the frame count on its own", () => {
    expect(isAllowedSize(readImageSize(webpAnimated(1, 1, 1000)))).toBe(true);
    expect(isAllowedSize(readImageSize(webpAnimated(1, 1, 1001)))).toBe(false);
  });

  it("refuses a frame whose image sub-chunk ends before the frame's declared end", () => {
    const frame = (declaredExtra: number) => {
      const vp8l = Uint8Array.from([..."VP8L"].map((c) => c.charCodeAt(0)).concat([5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0]));
      const header = new Uint8Array(16);
      const size = header.length + vp8l.length + declaredExtra;
      const anmf = new Uint8Array(8 + size);
      anmf.set([..."ANMF"].map((c) => c.charCodeAt(0)));
      new DataView(anmf.buffer).setUint32(4, size, true);
      anmf.set(header, 8);
      anmf.set(vp8l, 24);
      return anmf;
    };
    const file = (extra: number) => {
      const animated = webpAnimated(100, 100, 0);
      return concatParts([animated, frame(extra)]);
    };
    expect(readImageSize(file(0))?.frames).toBe(1);
    expect(isAllowedSize(readImageSize(file(2)))).toBe(false);
  });

  it("does not refuse a valid animation whose head is cut inside a frame", () => {
    const file = webpAnimated(100, 100, 50);
    for (let cut = 31; cut < file.length; cut++) {
      expect(readImageSize(file.subarray(0, cut))?.frames, `cut at ${cut}`).not.toBe(Infinity);
    }
  });

  it("refuses a full file whose last frame claims more bytes than the file has", () => {
    const file = webpAnimated(100, 100, 3);
    const lastAnmf = file.length - 38;
    new DataView(file.buffer).setUint32(lastAnmf + 4, 30 + 1000, true);
    const dataUri = `data:image/webp;base64,${Buffer.from(file).toString("base64")}`;
    expect(checkDataImage(dataUri)).toBeNull();
  });

  it("refuses frames nested inside another frame's declared size", () => {
    const outer = webpAnimated(100, 100, 3);
    // Grow the first ANMF's declared size so the next two ANMF chunks fall inside it.
    const firstAnmf = 12 + 18;
    new DataView(outer.buffer).setUint32(firstAnmf + 4, 30 + 2 * 38, true);
    expect(isAllowedSize(readImageSize(outer))).toBe(false);
  });

  it("counts frames against the pixel limit", () => {
    expect(readImageSize(webpAnimated(4000, 4000, 4))?.frames).toBe(4);
    expect(isAllowedSize(readImageSize(webpAnimated(4000, 4000, 4)))).toBe(false);
    expect(isAllowedSize(readImageSize(webpAnimated(1000, 1000, 4)))).toBe(true);
  });
});

describe("loadCheckedImage", () => {
  const files: Record<string, Uint8Array> = {
    small: pngHeader(512, 512),
    huge: pngHeader(60000, 60000),
    html: new TextEncoder().encode("<!doctype html><p>not an image</p>"),
    bigsvg: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'>" + " ".repeat(300_000) + "</svg>"),
    smallsvg: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>x</script></svg>"),
    bigsvg2: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'>" + " ".repeat(1_100_000) + "</svg>"),
    gif: gifFile(400, 300, 1),
    hugepadded: padded(pngHeader(60000, 60000), 3_000_000),
    bigphoto: padded(jpegHeader(6000, 4000), 200_000),
    exifphoto: jpegWithMetadata(6000, 4000),
    svgsized: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' width='512' height='256' viewBox='0 0 512 256'><rect/></svg>"
    ),
  };
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    const body = files[(req.url ?? "").split("/").pop() ?? ""];
    if (!body) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(body);
  });
  const OTHER = "https://other.example";
  const realFetch = globalThis.fetch;
  let base = "";
  const stubLocalFetch = () =>
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      realFetch(String(url).replace(GATEWAY, base).replace(OTHER, base), init)
    );
  const at = (name: string) => `${GATEWAY}/ipfs/${CIDV0}/${name}`;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stubLocalFetch();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    server.close();
  });

  it.each(["small", "gif", "bigphoto", "exifphoto"])("returns the gateway URL itself for %s", async (name) => {
    expect(await loadCheckedImage(at(name))).toBe(at(name));
  });

  it.each(["huge", "hugepadded", "html", "missing", "smallsvg", "bigsvg", "bigsvg2", "svgsized"])(
    "returns null for gateway file %s",
    async (name) => {
      expect(await loadCheckedImage(at(name))).toBeNull();
    }
  );

  it("returns a blob URL for an image within the limits on another host", async () => {
    expect(String(await loadCheckedImage(`${OTHER}/small`))).toMatch(/^blob:/);
    expect(String(await loadCheckedImage(`${OTHER}/exifphoto`))).toMatch(/^blob:/);
  });

  it("returns a blob copy, not the URL, for an IPFS path on another host", async () => {
    expect(String(await loadCheckedImage(`${OTHER}/ipfs/${CIDV0}/small`))).toMatch(/^blob:/);
  });

  it("treats a gateway URL without a valid IPFS path as another host", async () => {
    expect(await loadCheckedImage(`${GATEWAY}/ipfs/../x/smallsvg`)).toBeNull();
  });

  it.each([`${OTHER}/smallsvg`, `${OTHER}/huge`, "http://other.example/small", "javascript:alert(1)", null])(
    "returns null for %s",
    async (url) => {
      expect(await loadCheckedImage(url)).toBeNull();
    }
  );

  it("runs at most four checks at once and lets a waiting check be aborted", async () => {
    const started: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      started.push(init.signal as AbortSignal);
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      );
    });
    const callers = Array.from({ length: 6 }, () => new AbortController());
    const results = callers.map((c, n) => loadCheckedImage(`${OTHER}/hang${n}`, { signal: c.signal }));
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toHaveLength(4);
    callers[5].abort();
    expect(await results[5]).toBeNull();
    callers[0].abort();
    expect(started[0].aborted).toBe(true);
    expect(await results[0]).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toHaveLength(5);
    for (const c of callers) c.abort();
    await Promise.all(results);
    vi.unstubAllGlobals();
    stubLocalFetch();
  });

  it("frees every limiter slot after aborts", async () => {
    const started: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      started.push(init.signal as AbortSignal);
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      );
    });
    const callers = Array.from({ length: 4 }, () => new AbortController());
    const results = callers.map((c, n) => loadCheckedImage(`${OTHER}/slot${n}`, { signal: c.signal }));
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toHaveLength(4);
    for (const c of callers) c.abort();
    await Promise.all(results);
    vi.unstubAllGlobals();
    stubLocalFetch();
  });

  it("gives up on a host that never answers after 30 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      );
    });
    const result = loadCheckedImage(`${OTHER}/stalled`);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeNull();
    expect(signal?.aborted).toBe(true);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stubLocalFetch();
  });

  const live: AbortController[] = [];
  afterEach(() => {
    for (const c of live.splice(0)) c.abort();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stubLocalFetch();
  });

  it("keeps four stalled checks on another host from delaying a gateway check", async () => {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      if (isGateway(url)) return Promise.resolve(new Response(pngHeader(10, 10)));
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      );
    });
    const results = Array.from({ length: 5 }, (_, n) => {
      const c = new AbortController();
      live.push(c);
      return loadCheckedImage(`${OTHER}/hang${n}`, { signal: c.signal });
    });
    const gateway = await Promise.race([
      loadCheckedImage(at("small")),
      new Promise((resolve) => setTimeout(() => resolve("delayed"), 500)),
    ]);
    expect(gateway).toBe(at("small"));
    for (const c of live) c.abort();
    await Promise.all(results);
  });

  it("counts ENS avatars as another host, so stalled ones do not delay a gateway check", async () => {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      if (isGateway(url)) return Promise.resolve(new Response(pngHeader(10, 10)));
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      );
    });
    const results = Array.from({ length: 4 }, (_, n) => {
      const c = new AbortController();
      live.push(c);
      return loadCheckedImage(`https://metadata.ens.domains/mainnet/avatar/name${n}.eth`, { signal: c.signal });
    });
    const gateway = await Promise.race([
      loadCheckedImage(at("small")),
      new Promise((resolve) => setTimeout(() => resolve("delayed"), 500)),
    ]);
    expect(gateway).toBe(at("small"));
    for (const c of live) c.abort();
    await Promise.all(results);
  });

  it("keeps four stalled gateway checks from delaying a check on another host", async () => {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      if (!isGateway(url)) return Promise.resolve(new Response(pngHeader(10, 10)));
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      );
    });
    const results = Array.from({ length: 4 }, (_, n) => {
      const c = new AbortController();
      live.push(c);
      return loadCheckedImage(at(`hang${n}`), { signal: c.signal });
    });
    const other = await Promise.race([
      loadCheckedImage(`${OTHER}/small`),
      new Promise((resolve) => setTimeout(() => resolve("delayed"), 500)),
    ]);
    expect(String(other)).toMatch(/^blob:/);
    for (const c of live) c.abort();
    await Promise.all(results);
  });

  it("limits each pool to four checks", async () => {
    const started: string[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      started.push(String(url));
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      );
    });
    const callers = Array.from({ length: 12 }, () => new AbortController());
    live.push(...callers);
    const results = callers.map((c, n) =>
      loadCheckedImage(n % 2 ? at(`g${n}`) : `${OTHER}/o${n}`, { signal: c.signal })
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(started.filter((u) => isGateway(u))).toHaveLength(4);
    expect(started.filter((u) => !isGateway(u))).toHaveLength(4);
    await Promise.all(results.map((r, n) => (callers[n].abort(), r)));
  });

  it("starts the 30 second timeout when a check gets its slot, not when it queues", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const signals: Record<string, AbortSignal> = {};
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      signals[String(url)] = init.signal as AbortSignal;
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      );
    });
    const results = Array.from({ length: 5 }, (_, n) => loadCheckedImage(`${OTHER}/q${n}`));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await Promise.all(results.slice(0, 4))).toEqual([null, null, null, null]);
    expect(signals[`${OTHER}/q4`]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signals[`${OTHER}/q4`]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await results[4]).toBeNull();
  });

  it("refuses even a plain SVG, from the gateway or another host", async () => {
    expect(await loadCheckedImage(at("svgsized"))).toBeNull();
    expect(await loadCheckedImage(`${OTHER}/svgsized`)).toBeNull();
  });

  it("stops reading once the head or the byte cap rejects the image", async () => {
    let pulled = 0;
    const stream = (head: Uint8Array, total: number) =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = pulled === 0 ? padded(head, 1_000_000) : new Uint8Array(1_000_000);
          pulled += chunk.length;
          if (pulled > total) controller.close();
          else controller.enqueue(chunk);
        },
      });
    const respond = (head: Uint8Array, total: number) => {
      pulled = 0;
      vi.stubGlobal("fetch", async () => new Response(stream(head, total)));
    };
    const url = `${OTHER}/streamed`;
    respond(pngHeader(60000, 60000), 30_000_000);
    expect(await loadCheckedImage(url)).toBeNull();
    expect(pulled).toBeLessThanOrEqual(2_000_000); // one chunk may be queued ahead
    respond(Uint8Array.from([0xff, 0xd8]), 30_000_000);
    expect(await loadCheckedImage(url)).toBeNull();
    expect(pulled).toBeLessThanOrEqual(IMAGE_LIMITS.maxBytes + 2_000_000);
    vi.unstubAllGlobals();
    stubLocalFetch();
  });

  it("fetches without credentials or a referrer", async () => {
    let init: RequestInit | undefined;
    vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
      init = options;
      return new Response(pngHeader(10, 10));
    });
    await loadCheckedImage(`${OTHER}/small`);
    expect(init).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
    vi.unstubAllGlobals();
    stubLocalFetch();
  });

  it("stops reading a large body that is not an image at the head check", async () => {
    let pulled = 0;
    const html = new TextEncoder().encode("<!doctype html>" + "x".repeat(999_985));
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += html.length;
              if (pulled > 30_000_000) controller.close();
              else controller.enqueue(html);
            },
          })
        )
    );
    expect(await loadCheckedImage(`${OTHER}/page`)).toBeNull();
    expect(pulled).toBeLessThanOrEqual(2_000_000);
    vi.unstubAllGlobals();
    stubLocalFetch();
  });

  it("sends no Range or Referer header", async () => {
    await loadCheckedImage(`${OTHER}/small`);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((h) => !h.range && !h.referer)).toBe(true);
  });
});

describe("checkDataImage", () => {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const smallPng = `data:image/png;base64,${b64(pngHeader(64, 64))}`;

  it("returns a data: image within the limits", () => {
    expect(checkDataImage(smallPng)).toBe(smallPng);
    expect(checkDataImage(`data:image/gif;base64,${b64(gifFile(400, 300, 1))}`)).not.toBeNull();
  });

  it.each([
    `data:image/png;base64,${b64(pngHeader(60000, 60000))}`,
    `data:text/html;base64,${b64(new TextEncoder().encode("<p>x</p>"))}`,
    `data:image/png;base64,${b64(new TextEncoder().encode("<p>x</p>"))}`,
    "data:image/png;base64,!!!",
    "https://x.example/a.png",
    `data:image/svg+xml;base64,${b64(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))}`,
    `data:image/png;base64,${"A".repeat(30_000_000)}`,
  ])("returns null for %s", (value) => {
    expect(checkDataImage(value)).toBeNull();
  });
});
