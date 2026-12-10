import { sanitizeUrl } from "@braintree/sanitize-url";

import { IPFS_GATEWAY } from "consts/index";

const BLANK_URL = "about:blank";
const MAX_NAVIGATION_URL_CHARS = 2048;

const getGatewayOrigin = () => new URL(IPFS_GATEWAY).origin;

export const sanitizeHref = (url: string) => {
  if (!url || typeof url !== "string") {
    return "";
  }

  try {
    const sanitized = sanitizeUrl(url.trim());
    return sanitized === BLANK_URL ? "" : sanitized;
  } catch {
    return "";
  }
};

export const isValidUrl = (url: string): boolean => {
  return sanitizeHref(url) !== "";
};

export const getSafeNavigationUrl = (url: string) => {
  if (typeof url !== "string" || url.length > MAX_NAVIGATION_URL_CHARS) {
    return undefined;
  }

  const safe = sanitizeHref(url);
  if (!safe) {
    return undefined;
  }

  try {
    const parsed = new URL(safe.startsWith("//") ? `https:${safe}` : safe);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : undefined;
  } catch {
    return undefined;
  }
};

export const getAllowedAttachmentUrl = (url: string) => {
  if (typeof url !== "string" || url.length > MAX_NAVIGATION_URL_CHARS) {
    return undefined;
  }

  const safe = sanitizeHref(url);
  if (!safe) {
    return undefined;
  }

  try {
    const parsed = new URL(safe);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.origin !== getGatewayOrigin() ||
      !parsed.pathname.startsWith("/ipfs/")
    ) {
      return undefined;
    }

    return parsed.href;
  } catch {
    return undefined;
  }
};
