import React from "react";

import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { IdenticonOrAvatar } from "./AccountDisplay";

const useCheckedImage = vi.hoisted(() => vi.fn());
vi.mock("hooks/useCheckedImage", () => ({ useCheckedImage }));
vi.mock("react-identicons", () => ({ default: () => <span data-testid="identicon" /> }));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: undefined }),
  useChainId: () => 1,
  useEnsName: () => ({ data: "nick.eth" }),
}));

const ADDRESS = "0x0000000000000000000000000000000000000001";

describe("IdenticonOrAvatar", () => {
  it("loads the ENS avatar from the metadata service through the size check", () => {
    useCheckedImage.mockReturnValue({ status: "ready", src: "blob:avatar", ref: () => {} });
    const { container } = render(<IdenticonOrAvatar address={ADDRESS} />);
    expect(useCheckedImage).toHaveBeenCalledWith("https://metadata.ens.domains/mainnet/avatar/nick.eth");
    expect(container.querySelector("img")).toHaveAttribute("src", "blob:avatar");
  });

  it("shows the identicon when checked avatar bytes fail to decode", () => {
    useCheckedImage.mockReturnValue({ status: "ready", src: "blob:avatar", ref: () => {} });
    const { container, getByTestId } = render(<IdenticonOrAvatar address={ADDRESS} />);
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(getByTestId("identicon")).toBeInTheDocument();
  });

  it("shows the identicon when the avatar fails the check", () => {
    useCheckedImage.mockReturnValue({ status: "failed", ref: () => {} });
    const { container, getByTestId } = render(<IdenticonOrAvatar address={ADDRESS} />);
    expect(container.querySelector("img")).toBeNull();
    expect(getByTestId("identicon")).toBeInTheDocument();
  });
});
