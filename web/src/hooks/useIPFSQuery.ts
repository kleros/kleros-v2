import { useQuery } from "@tanstack/react-query";

import { getIpfsUrl } from "utils/getIpfsUrl";
import { isUndefined } from "utils/index";

export const useIPFSQuery = (ipfsPath?: string) => {
  const isEnabled = !isUndefined(ipfsPath);
  return useQuery({
    queryKey: [`IPFS${ipfsPath}`],
    enabled: isEnabled,
    staleTime: Infinity,
    queryFn: async () => {
      if (isEnabled) {
        const url = getIpfsUrl(ipfsPath);
        if (!url) throw new Error("Not an IPFS path");
        return fetch(url).then(async (res) => await res.json());
      }
      return undefined;
    },
  });
};
