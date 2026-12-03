// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";

import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { getIpfsUrl } from "./getIpfsUrl";
import {
  checkDataImage,
  IMAGE_LIMITS,
  isAllowedSize,
  loadCheckedImage,
  readImageSize,
  toGatewayUrl,
} from "./imageGuard";

// The SVG rule parses with DOMParser, which this node environment lacks.
globalThis.DOMParser = new JSDOM().window.DOMParser;

const GATEWAY = "https://cdn.kleros.link";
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
    `/ipfs/${CIDV0}@evil.example`,
    `/ipfs/${CIDV0}?x=1`,
    "",
    undefined,
    "https://evil.example/not-ipfs/x",
  ])("rejects %s", (input) => {
    expect(toGatewayUrl(input)).toBeNull();
  });
});

describe("IMAGE_LIMITS", () => {
  it("pins the agreed limits", () => {
    expect(IMAGE_LIMITS).toEqual({
      maxSide: 8192,
      maxPixels: 50_000_000,
      maxBytes: 20_000_000,
      maxSvgBytes: 1_000_000,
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
  const body = concatParts([vp8x, ...Array.from({ length: frames }, () => chunk("ANMF", 16))]);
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

const svgWithPng = (w: number, h: number, prefix = "data:image/png;base64,") => {
  const png = Buffer.from(pngHeader(w, h)).toString("base64");
  return new TextEncoder().encode(`<svg xmlns='http://www.w3.org/2000/svg'><image href='${prefix}${png}'/></svg>`);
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

  it("uses the first APNG acTL, as decoders do", () => {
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
    const base = pngHeader(7000, 7000);
    const ihdrEnd = 8 + 25;
    const apng = concatParts([base.subarray(0, ihdrEnd), actl(1000), actl(1), base.subarray(ihdrEnd)]);
    expect(readImageSize(apng)?.frames).toBe(1000);
    expect(isAllowedSize(readImageSize(apng))).toBe(false);
  });
});

describe("animated WebP", () => {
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
    svgbomb: svgWithPng(60000, 60000),
    svgsmallraster: svgWithPng(64, 64),
    svgentity: svgWithPng(60000, 60000, "data&#58;image/png;base64,"),
    svgoctet: svgWithPng(60000, 60000, "data:application/octet-stream;base64,"),
    svgspace: svgWithPng(60000, 60000, "data: image/png;base64,"),
    svgcssescape: svgWithPng(60000, 60000, "data\\3a image/png;base64,"),
    svgdtd: new TextEncoder().encode(
      "<!DOCTYPE svg [<!ENTITY d 'data:'>]><svg xmlns='http://www.w3.org/2000/svg'><image href='&d;x'/></svg>"
    ),
    svgstyleurl: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><style>rect{mask:url(data:image/png;base64,AAAA)}</style><rect/></svg>"
    ),
    svgtabscheme: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><use href='da\tta:image/svg+xml;base64,AAAA'/></svg>"
    ),
    svgcdata: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><style>rect{mask:ur<![CDATA[l(x)]]>}</style><rect/></svg>"
    ),
    svginternalref: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><!-- Generator: x --><defs><path id='p'/></defs><use href='#p'/></svg>"
    ),
    svgpicomment: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><?pi <!-- ?><image href='data:image/png;base64,AAAA'/><!-- --></svg>"
    ),
    svgprefixedfo: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' xmlns:s='http://www.w3.org/2000/svg'><s:foreignObject>" +
        "<img xmlns='http://www.w3.org/1999/xhtml' src='data:image/png;base64,AAAA'/></s:foreignObject></svg>"
    ),
    svgprefixedset: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' xmlns:s='http://www.w3.org/2000/svg'><s:image href='#x'>" +
        "<s:set attributeName='href' to='data:image/png;base64,AAAA'/></s:image></svg>"
    ),
    svguseloop: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><defs><g id='a'><rect/></g>" +
        "<g id='b'><use href='#a'/><use href='#a'/></g></defs><use href='#b'/></svg>"
    ),
    svgcssescapeonly: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><style>rect{fill:\\75rl(x)}</style><rect/></svg>"
    ),
    svgentityonly: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><rect style='mask:&#117;rl(data:image/png;base64,AAAA)'/></svg>"
    ),
    svggradient: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><defs><linearGradient id='g'><stop offset='0'/>" +
        "</linearGradient></defs><rect fill='url(#g)'/></svg>"
    ),
    svgprefixeduse: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' xmlns:s='http://www.w3.org/2000/svg'><defs><g id='a'><rect/></g>" +
        "<g id='b'><s:use href='#a'/><s:use href='#a'/></g></defs><use href='#b'/></svg>"
    ),
    svgmaskchain: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><defs><mask id='m1'><rect/></mask>" +
        "<mask id='m2'><rect mask='url(#m1)'/><rect mask='url(#m1)'/></mask></defs><rect mask='url(#m2)'/></svg>"
    ),
    svgstylesheetpi: new TextEncoder().encode(
      "<?xml-stylesheet type='text/css' href='data:text/css,rect%7Bfill:red%7D'?>" +
        "<svg xmlns='http://www.w3.org/2000/svg'><rect/></svg>"
    ),
    svgstylefanout: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><style>rect{mask:url(#m)}</style>" +
        `<defs><mask id='m'>${"<circle/>".repeat(100)}</mask></defs>${"<rect/>".repeat(300)}</svg>`
    ),
    svgxmldecl: new TextEncoder().encode(
      "<?xml version='1.0' encoding='UTF-8'?><svg xmlns='http://www.w3.org/2000/svg'>" +
        "<clipPath id='c'><rect/></clipPath><rect clip-path='url(#c)'/></svg>"
    ),
    svgvarindirect: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' style='--m:url(#m)'><defs><mask id='m'><rect/></mask></defs>" +
        "<rect style='mask:var(--m)'/></svg>"
    ),
    svgstyleref: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><style>rect{mask:url(#m)}</style>" +
        "<defs><mask id='m'><circle/></mask></defs><rect/></svg>"
    ),
    svglatin1: new TextEncoder().encode(
      "<?xml version='1.0' encoding='ISO-8859-1'?><svg xmlns='http://www.w3.org/2000/svg'><rect/></svg>"
    ),
    svgplainstyle: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><style>.a{fill:#fff}</style><rect class='a'/></svg>"
    ),
    svgfanout: new TextEncoder().encode(
      `<svg xmlns='http://www.w3.org/2000/svg'><defs><path id='p' d='${"M0 0L1 1".repeat(20_000)}'/></defs>` +
        `${"<use href='#p'/>".repeat(50)}</svg>`
    ),
    svghuge: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' width='100000' height='10'><rect/></svg>"
    ),
    svgtall: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1000'><rect/></svg>"),
    svgfilterattr: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><rect filter='blur(9px)'/></svg>"),
    svgcssfilter: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><rect style='filter:blur(9px)'/></svg>"
    ),
    svgkeyframes: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><style>@keyframes s{to{opacity:0}}</style><rect/></svg>"
    ),
    svghrefonly: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><linearGradient id='g' href='https://x.example/g'/></svg>"
    ),
    svgsized: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' width='512' height='256' viewBox='0 0 512 256'><rect/></svg>"
    ),
    svgcsscomment: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><rect style='fil/**/ter:blur(9px)'/></svg>"
    ),
    svginches: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' width='100in' height='100in'><rect/></svg>"
    ),
    svgcsssize: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><style>svg{width:100000px}</style><rect/></svg>"
    ),
    svgpxsize: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg' width='64px' height='100%'><rect/></svg>"
    ),
    svgdataname: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg' data-name='logo'><rect/></svg>"),
    svgurlencoded: new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><image href='data:image/svg+xml,%3Csvg%3E%3C/svg%3E'/></svg>"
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

  it.each([
    "small",
    "gif",
    "bigsvg",
    "bigphoto",
    "exifphoto",
    "svgdataname",
    "svginternalref",
    "svggradient",
    "svgxmldecl",
    "svgplainstyle",
    "svgsized",
    "svgpxsize",
  ])("returns the gateway URL itself for %s", async (name) => {
    expect(await loadCheckedImage(at(name))).toBe(at(name));
  });

  it.each([
    "bigsvg2",
    "huge",
    "hugepadded",
    "html",
    "missing",
    "svgbomb",
    "svgurlencoded",
    "svgentity",
    "svgoctet",
    "svgspace",
    "svgcssescape",
    "svgdtd",
    "svgsmallraster",
    "svgstyleurl",
    "svgtabscheme",
    "svgcdata",
    "svgpicomment",
    "smallsvg",
    "svgprefixedfo",
    "svgprefixedset",
    "svguseloop",
    "svgcssescapeonly",
    "svgentityonly",
    "svgprefixeduse",
    "svgmaskchain",
    "svgstylesheetpi",
    "svgstylefanout",
    "svgvarindirect",
    "svgstyleref",
    "svglatin1",
    "svgfanout",
    "svghuge",
    "svgtall",
    "svgfilterattr",
    "svgcssfilter",
    "svgkeyframes",
    "svghrefonly",
    "svgcsscomment",
    "svginches",
    "svgcsssize",
  ])("returns null for gateway file %s", async (name) => {
    expect(await loadCheckedImage(at(name))).toBeNull();
  });

  it("returns a blob URL for an image within the limits on another host", async () => {
    expect(String(await loadCheckedImage(`${OTHER}/small`))).toMatch(/^blob:/);
    expect(String(await loadCheckedImage(`${OTHER}/exifphoto`))).toMatch(/^blob:/);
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

  it("checks a gateway SVG with many unterminated comments and quotes in linear time", async () => {
    const svg = new TextEncoder().encode(
      `<svg xmlns='http://www.w3.org/2000/svg'>${"<!-- href='x ".repeat(40_000)}</svg>`
    );
    vi.stubGlobal("fetch", async () => new Response(svg));
    const started = performance.now();
    await loadCheckedImage(at("manyopenings"));
    expect(performance.now() - started).toBeLessThan(1000);
    vi.unstubAllGlobals();
    stubLocalFetch();
  });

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

  it("accepts a plain SVG from the gateway but never from another host", async () => {
    expect(await loadCheckedImage(at("svgsized"))).toBe(at("svgsized"));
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
