import { toGatewayUrl } from "./imageGuard";

/** Returns the gateway URL for an IPFS reference, or null when the value is not one. */
export const getIpfsUrl = (url: string): string | null => toGatewayUrl(url);
