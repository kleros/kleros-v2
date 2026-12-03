import React from "react";
import { ThemeProvider } from "styled-components";

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { lightTheme } from "styles/themes";

import MarkdownRenderer from "./MarkdownRenderer";

const loadCheckedImage = vi.hoisted(() => vi.fn<(url: string | null) => Promise<string | null>>());
vi.mock("utils/imageGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("utils/imageGuard")>()),
  loadCheckedImage,
}));
vi.mock("components/ExternalLinkWarning", () => ({
  default: ({ isOpen, sanitizedUrl }: { isOpen: boolean; sanitizedUrl: string }) =>
    isOpen ? <div role="dialog">{sanitizedUrl}</div> : null,
}));

const CID = "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";
const GATEWAY_IMAGE = `https://cdn.kleros.link/ipfs/${CID}/logo.png`;

const renderMarkdown = (content: string) =>
  render(
    <ThemeProvider theme={lightTheme}>
      <MarkdownRenderer content={content} />
    </ThemeProvider>
  );

describe("MarkdownRenderer images", () => {
  beforeEach(() => {
    loadCheckedImage.mockReset();
  });

  it("shows a gateway image after the size check passes", async () => {
    loadCheckedImage.mockImplementation(async (url) => url);
    renderMarkdown(`![logo](${GATEWAY_IMAGE})`);
    expect(await screen.findByRole("img", { name: "logo" })).toHaveAttribute("src", GATEWAY_IMAGE);
    expect(loadCheckedImage).toHaveBeenCalledWith(GATEWAY_IMAGE, expect.anything());
  });

  it("shows a message and a link when the size check rejects a gateway image", async () => {
    loadCheckedImage.mockResolvedValue(null);
    renderMarkdown(`![logo](${GATEWAY_IMAGE})`);
    expect(await screen.findByText("misc.image_not_shown")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "logo" })).toHaveAttribute("href", GATEWAY_IMAGE);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("falls back to the message and link when a checked image fails to load", async () => {
    loadCheckedImage.mockImplementation(async (url) => url);
    renderMarkdown(`![logo](${GATEWAY_IMAGE})`);
    fireEvent.error(await screen.findByRole("img", { name: "logo" }));
    expect(await screen.findByText("misc.image_not_shown")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("shows an image from another host inline when the check passes", async () => {
    loadCheckedImage.mockResolvedValue("blob:checked");
    renderMarkdown("![x](https://other.example/x.png)");
    expect(await screen.findByRole("img", { name: "x" })).toHaveAttribute("src", "blob:checked");
    expect(loadCheckedImage).toHaveBeenCalledWith("https://other.example/x.png", expect.anything());
  });

  it("keeps the link-warning placeholder when an image from another host fails the check", async () => {
    loadCheckedImage.mockResolvedValue(null);
    const { container } = renderMarkdown("![x](https://evil.example/x.png)");
    await waitFor(() => expect(loadCheckedImage).toHaveBeenCalled());
    expect(container.querySelector("img")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "misc.image_from_host" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("https://evil.example/x.png");
  });
});
