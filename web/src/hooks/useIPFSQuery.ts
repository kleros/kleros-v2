import { useQuery } from "@tanstack/react-query";

import { getIpfsUrl } from "utils/getIpfsUrl";
import { isUndefined } from "utils/index";

export const useIPFSQuery = (ipfsPath?: string) => {
  const url = isUndefined(ipfsPath) ? null : getIpfsUrl(ipfsPath);
  const isEnabled = url !== null;
  return useQuery({
    queryKey: [`IPFS${ipfsPath}`],
    enabled: isEnabled,
    staleTime: Infinity,
    queryFn: async () => {
      if (url) return fetch(url).then(async (res) => await res.json());
      return undefined;
    },
  });
};
