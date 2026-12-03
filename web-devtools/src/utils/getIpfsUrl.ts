import { IPFS_GATEWAY } from "consts/index";

const GATEWAY_ORIGIN = new URL(IPFS_GATEWAY).origin;
const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,})$/;

/** Returns `<gateway>/ipfs/<cid>[/path]` for IPFS references, or null for anything else.
 *  Same rules as `toGatewayUrl` in web/src/utils/imageGuard.ts. */
export const getIpfsUrl = (value: unknown): string | null => {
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
