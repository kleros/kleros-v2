import { IPFS_GATEWAY } from "consts/index";

const GATEWAY_ORIGIN = new URL(IPFS_GATEWAY).origin;
const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,199})$/;

/** Returns `<gateway>/ipfs/<cid>[/path]` for IPFS references, or null for anything else.
 *  Same rules as `toGatewayUrl` in web/src/utils/imageGuard.ts. */
export const getIpfsUrl = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length === 0) return null;
  let path = value.trim();
  if (path.startsWith("ipfs://")) {
    const rest = path.slice(7);
    const cut = rest.search(/[?#]/);
    path = "/ipfs/" + (cut < 0 ? rest : rest.slice(0, cut));
  } else if (path.startsWith("ipfs/")) path = "/" + path;
  else if (/^https:\/\//i.test(path)) {
    try {
      const parsed = new URL(path);
      if (parsed.username || parsed.password) return null;
      path = parsed.pathname;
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
  try {
    const url = new URL(path, GATEWAY_ORIGIN);
    const segments = url.pathname.split("/");
    return url.origin === GATEWAY_ORIGIN && segments[1] === "ipfs" && segments[2] === match[1] ? url.href : null;
  } catch {
    return null;
  }
};
