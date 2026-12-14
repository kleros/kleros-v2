import React from "react";
import { ThemeProvider } from "styled-components";

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSafeNavigationUrl, sanitizeHref } from "utils/urlValidation";

import { lightTheme } from "styles/themes";

import UnverifiedLink from "./UnverifiedLink";

vi.mock("components/ExternalLinkWarning", () => ({
  default: ({ isOpen, sanitizedUrl }: { isOpen: boolean; sanitizedUrl: string }) =>
    isOpen ? <div role="dialog">{sanitizedUrl}</div> : null,
}));

const renderLink = (value?: string | null) =>
  render(
    <ThemeProvider theme={lightTheme}>
      <UnverifiedLink value={value}>Dispute policy</UnverifiedLink>
    </ThemeProvider>
  );

const attributesHolding = (container: HTMLElement, needle: string) =>
  Array.from(container.querySelectorAll("*")).filter((element) =>
    Array.from(element.attributes).some((attribute) => attribute.value.includes(needle))
  );

describe("UnverifiedLink", () => {
  it("opens an https link through the external-link warning, not by navigation", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { container } = renderLink("https://other.example/policy.pdf");
    expect(container.querySelector("a")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Dispute policy" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("https://other.example/policy.pdf");
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it.each(["javascript:alert(1)", "/ipfs/not-a-cid", "http://other.example/x"])(
    "shows %s as plain text with no href",
    (value) => {
      const { container } = renderLink(value);
      expect(container.querySelector("a, [href]")).toBeNull();
      expect(screen.queryByRole("button", { name: "Dispute policy" })).toBeNull();
      expect(container).toHaveTextContent("Dispute policy");
      expect(screen.getByText(`(misc.link_not_verified ${value})`)).toBeInTheDocument();
    }
  );

  it.each([undefined, "", "   "])("renders nothing for %j", (value) => {
    const { container } = renderLink(value);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("UnverifiedLink with stored values of any type", () => {
  it.each([1, true, {}, [], null, 0, Symbol.iterator])("renders nothing and does not throw for %s", (value) => {
    const { container } = render(
      <ThemeProvider theme={lightTheme}>
        <UnverifiedLink value={value as unknown as string}>Dispute policy</UnverifiedLink>
      </ThemeProvider>
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("UnverifiedLink with a very long value", () => {
  const long = "x".repeat(1_000_000);
  const writeText = vi.fn().mockResolvedValue(undefined);
  const valueText = () => screen.getByText(/misc\.link_not_verified/).textContent ?? "";

  beforeEach(() => {
    writeText.mockClear();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });

  it("shows the first 120 characters and an ellipsis", () => {
    renderLink(long);
    expect(valueText()).toBe(`(misc.link_not_verified ${"x".repeat(120)}…)`);
  });

  it("shows a short value whole, with no expand button", () => {
    renderLink("a".repeat(120));
    expect(valueText()).toBe(`(misc.link_not_verified ${"a".repeat(120)})`);
    expect(screen.queryByRole("button", { name: "misc.show_full_link" })).toBeNull();
  });

  it("expands in place up to 10,000 characters", async () => {
    renderLink(long);
    await userEvent.click(screen.getByRole("button", { name: "misc.show_full_link" }));
    expect(valueText()).toBe(`(misc.link_not_verified ${"x".repeat(10_000)}…)`);
    expect(screen.queryByRole("button", { name: "misc.show_full_link" })).toBeNull();
  });

  it("expands a value under 10,000 characters whole", async () => {
    renderLink("y".repeat(500));
    await userEvent.click(screen.getByRole("button", { name: "misc.show_full_link" }));
    expect(valueText()).toBe(`(misc.link_not_verified ${"y".repeat(500)})`);
  });

  it("copies the exact full value, untrimmed", async () => {
    const padded = ` ${long} `;
    renderLink(padded);
    await userEvent.click(screen.getByRole("button", { name: "misc.copy_link" }));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe(padded);
  });

  it("never puts the value in an attribute, collapsed or expanded", async () => {
    const { container } = renderLink(long);
    expect(attributesHolding(container, "xxxxxxxx")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "misc.show_full_link" }));
    expect(attributesHolding(container, "xxxxxxxx")).toEqual([]);
  });

  it("never puts a short value in an attribute", () => {
    const { container } = renderLink("short-unverified-value");
    expect(attributesHolding(container, "short-unverified-value")).toEqual([]);
  });

  it("never puts a whitespace-padded value in an attribute", async () => {
    const { container } = renderLink(`  \n${"z".repeat(500)}\t `);
    expect(attributesHolding(container, "zzzzzzzz")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "misc.show_full_link" }));
    expect(attributesHolding(container, "zzzzzzzz")).toEqual([]);
  });

  it("never puts an https value over the cap in an attribute", async () => {
    const { container } = renderLink(`https://other.example/${"q".repeat(5000)}`);
    expect(attributesHolding(container, "qqqqqqqq")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "misc.show_full_link" }));
    expect(attributesHolding(container, "qqqqqqqq")).toEqual([]);
  });
});

describe("UnverifiedLink with an https value", () => {
  it("leaves no title on the button of an https link", () => {
    const { container } = renderLink(`https://other.example/${"a".repeat(1000)}`);
    expect(screen.getByRole("button", { name: "Dispute policy" })).toBeInTheDocument();
    expect(container.querySelector("[title]")).toBeNull();
  });

  it("keeps one-click navigation for a value of 2048 characters, with no title or href", async () => {
    const value = `https://other.example/${"a".repeat(2048 - "https://other.example/".length)}`;
    expect(value).toHaveLength(2048);
    const { container } = renderLink(value);
    expect(attributesHolding(container, "aaaaaaaa")).toEqual([]);
    expect(container.querySelector("[title], [href]")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Dispute policy" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(value);
  });

  it("keeps one-click navigation when the value is padded with whitespace", async () => {
    renderLink("  https://other.example/policy.pdf \n");
    await userEvent.click(screen.getByRole("button", { name: "Dispute policy" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("https://other.example/policy.pdf");
  });

  it("shows a value over 2048 characters as clipped text with the preview and copy controls", () => {
    const value = `https://other.example/${"a".repeat(2100)}`;
    renderLink(value);
    expect(screen.queryByRole("button", { name: "Dispute policy" })).toBeNull();
    expect(screen.getByText(/misc\.link_not_verified/).textContent).toBe(
      `(misc.link_not_verified ${value.slice(0, 120)}…)`
    );
    expect(screen.getByRole("button", { name: "misc.show_full_link" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "misc.copy_link" })).toBeInTheDocument();
  });
});

describe("UnverifiedLink with an https value of extreme size", () => {
  it("does not stall on a value made of nested entities", () => {
    const value = `https://other.example/${"&" + "#38;".repeat(20_000)}`;
    const started = performance.now();
    renderLink(value);
    expect(performance.now() - started).toBeLessThan(500);
    expect(screen.queryByRole("button", { name: "Dispute policy" })).toBeNull();
    expect(screen.getByText(/misc\.link_not_verified/).textContent).toBe(
      `(misc.link_not_verified ${value.slice(0, 120)}…)`
    );
  });

  it("getSafeNavigationUrl refuses a value over 2048 characters and sanitizeHref does not", () => {
    const value = `https://other.example/${"a".repeat(3000)}`;
    expect(getSafeNavigationUrl(value)).toBeUndefined();
    expect(sanitizeHref(value)).toBe(value);
    expect(getSafeNavigationUrl("https://other.example/a")).toBe("https://other.example/a");
  });
});

describe("UnverifiedLink state and stored length", () => {
  it("collapses again when the value changes after an expansion", async () => {
    const first = "x".repeat(1000);
    const second = "y".repeat(1000);
    const { rerender } = renderLink(first);
    await userEvent.click(screen.getByRole("button", { name: "misc.show_full_link" }));
    expect(screen.getByText(/misc\.link_not_verified/).textContent).toBe(`(misc.link_not_verified ${first})`);
    rerender(
      <ThemeProvider theme={lightTheme}>
        <UnverifiedLink value={second}>Dispute policy</UnverifiedLink>
      </ThemeProvider>
    );
    expect(screen.getByText(/misc\.link_not_verified/).textContent).toBe(
      `(misc.link_not_verified ${second.slice(0, 120)}…)`
    );
    expect(screen.getByRole("button", { name: "misc.show_full_link" })).toBeInTheDocument();
  });

  it("applies the 2048 cap to the stored value, not to its trimmed form", () => {
    renderLink(`${" ".repeat(3000)}https://other.example/policy.pdf`);
    expect(screen.queryByRole("button", { name: "Dispute policy" })).toBeNull();
    expect(screen.getByRole("button", { name: "misc.copy_link" })).toBeInTheDocument();
  });
});

describe("UnverifiedLink with a URL that has credentials", () => {
  it.each([
    "https://cdn.kleros.link@evil.example/ipfs/policy.pdf",
    "https://user:secret@other.example/policy.pdf",
    "https://:secret@other.example/policy.pdf",
  ])("shows %s as text, with no button and no href", (value) => {
    const { container } = renderLink(value);
    expect(screen.queryByRole("button", { name: "Dispute policy" })).toBeNull();
    expect(container.querySelector("a, [href]")).toBeNull();
    expect(screen.getByText(`(misc.link_not_verified ${value})`)).toBeInTheDocument();
  });
});

describe("UnverifiedLink without URL.canParse", () => {
  beforeEach(() => {
    Object.defineProperty(URL, "canParse", { value: undefined, configurable: true });
  });

  afterEach(() => {
    delete (URL as { canParse?: unknown }).canParse;
  });

  it("renders an https value without throwing and shows it as text", () => {
    expect(() => renderLink("https://other.example/policy.pdf")).not.toThrow();
    expect(screen.queryByRole("button", { name: "Dispute policy" })).toBeNull();
    expect(screen.getByText("(misc.link_not_verified https://other.example/policy.pdf)")).toBeInTheDocument();
  });

  it("getSafeNavigationUrl fails closed", () => {
    expect(getSafeNavigationUrl("https://other.example/policy.pdf")).toBeUndefined();
  });
});
