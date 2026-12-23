import React from "react";
import { ThemeProvider } from "styled-components";

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

  it("tries again after a decode error when the image source changes", async () => {
    loadCheckedImage.mockImplementation(async (url) => url);
    const { rerender } = renderMarkdown(`![logo](${GATEWAY_IMAGE})`);
    fireEvent.error(await screen.findByRole("img", { name: "logo" }));
    expect(await screen.findByText("misc.image_not_shown")).toBeInTheDocument();
    const other = `https://cdn.kleros.link/ipfs/${CID}/other.png`;
    rerender(
      <ThemeProvider theme={lightTheme}>
        <MarkdownRenderer content={`![logo](${other})`} />
      </ThemeProvider>
    );
    expect(await screen.findByRole("img", { name: "logo" })).toHaveAttribute("src", other);
  });

  it("warns before following a link in content that arrives after mount", async () => {
    const { rerender } = renderMarkdown("");
    rerender(
      <ThemeProvider theme={lightTheme}>
        <MarkdownRenderer content="[out](https://attacker.example/page)" />
      </ThemeProvider>
    );
    // Links take pointer-events: none in this component's styles, so the click is dispatched directly.
    fireEvent.click(await screen.findByRole("link", { name: "out" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("https://attacker.example/page");
  });

  it.each(["[out](//attacker.example/page)", '<a href="/\\attacker.example/page">out</a>'])(
    "warns before following a link to another host in %s",
    async (content) => {
      renderMarkdown(content);
      fireEvent.click(await screen.findByRole("link", { name: "out" }));
      expect(await screen.findByRole("dialog")).toHaveTextContent("attacker.example/page");
    }
  );

  it.each(["#/cases/1", "/#/cases/1", "/cases/1", "./x"])("does not warn on the internal link %s", async (href) => {
    renderMarkdown(`[in](${href})`);
    fireEvent.click(await screen.findByRole("link", { name: "in" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("warns on a middle click and ignores other auxiliary buttons", async () => {
    renderMarkdown("[out](https://attacker.example/page)");
    const link = await screen.findByRole("link", { name: "out" });
    fireEvent(link, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent(link, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("https://attacker.example/page");
  });

  it("drops size attributes from raw HTML", () => {
    const { container } = renderMarkdown(
      '<table height="40000000" width="9"><tbody><tr><td height="40000000">x</td></tr></tbody></table><hr size="9">'
    );
    expect(container.querySelector("td")).not.toBeNull();
    expect(container.querySelector("[height], [width], [size]")).toBeNull();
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

describe("MarkdownRenderer checked images", () => {
  beforeEach(() => {
    loadCheckedImage.mockReset();
  });

  it.each([
    ["a gateway image", `![logo](${GATEWAY_IMAGE})`],
    ["an image from another host", "![logo](https://other.example/x.png)"],
    [
      "an image that sets its own size",
      '<img src="https://other.example/x.png" alt="logo" width="4000" height="4000">',
    ],
  ])("bounds the size of %s whatever its metadata says", async (_name, markdown) => {
    loadCheckedImage.mockImplementation(async (url) => url);
    renderMarkdown(markdown);
    const img = await screen.findByRole("img", { name: "logo" });
    expect(img).toHaveStyle({ maxWidth: "100%", objectFit: "contain" });
    expect(getComputedStyle(img).maxHeight).toMatch(
      /^\d*\.?\d+(px|rem|em|ch|vh|vw|vmin|vmax|svh|lvh|dvh)$|^(min|calc|clamp)\([^%]*\)$/
    );
  });
});

describe("MarkdownRenderer without URL.canParse", () => {
  beforeEach(() => {
    loadCheckedImage.mockReset();
    Object.defineProperty(URL, "canParse", { value: undefined, configurable: true });
  });

  afterEach(() => {
    delete (URL as { canParse?: unknown }).canParse;
  });

  it("does not throw on an image from another host and leaves it unchecked", () => {
    loadCheckedImage.mockResolvedValue("blob:checked");
    expect(() => renderMarkdown("![x](https://a.example/x.png)")).not.toThrow();
    expect(screen.queryByRole("img")).toBeNull();
    expect(loadCheckedImage).not.toHaveBeenCalledWith("https://a.example/x.png", expect.anything());
  });
});
