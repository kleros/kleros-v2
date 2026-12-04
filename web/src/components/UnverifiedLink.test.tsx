import React from "react";
import { ThemeProvider } from "styled-components";

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { lightTheme } from "styles/themes";

import UnverifiedLink from "./UnverifiedLink";

vi.mock("components/ExternalLinkWarning", () => ({
  default: ({ isOpen, sanitizedUrl }: { isOpen: boolean; sanitizedUrl: string }) =>
    isOpen ? <div role="dialog">{sanitizedUrl}</div> : null,
}));

const renderLink = (value?: string) =>
  render(
    <ThemeProvider theme={lightTheme}>
      <UnverifiedLink value={value}>Dispute policy</UnverifiedLink>
    </ThemeProvider>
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
      expect(container.querySelector("a, [href], button")).toBeNull();
      expect(container).toHaveTextContent("Dispute policy");
      expect(screen.getByText(`(misc.link_not_verified ${value})`)).toBeInTheDocument();
    }
  );

  it.each([undefined, "", "   "])("renders nothing for %j", (value) => {
    const { container } = renderLink(value);
    expect(container).toBeEmptyDOMElement();
  });
});
