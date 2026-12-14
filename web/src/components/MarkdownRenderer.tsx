import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import styled from "styled-components";

import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";

import { isExternalLink } from "utils/linkUtils";
import { sanitizeHref } from "utils/urlValidation";

import ExternalLinkWarning from "components/ExternalLinkWarning";
import MarkdownImage from "components/MarkdownImage";

type ExternalLinkHandler = (originalUrl: string, sanitizedUrl: string) => void;
const ExternalImageContext = createContext<ExternalLinkHandler>(() => {});

/** Stable component type for react-markdown, so re-renders do not remount images and restart their checks. */
/** Stable component type, so an image inside a link is not remounted on every render. */
const MarkdownLink = ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
  <a href={href} {...props}>
    {children}
  </a>
);

const MarkdownImg = ({ src, alt, title, width, height }: React.ImgHTMLAttributes<HTMLImageElement>) => (
  <MarkdownImage {...{ src, alt, title, width, height }} onExternalImage={useContext(ExternalImageContext)} />
);

const MarkdownContainer = styled.div`
  font-size: 16px;
  line-height: 1.6;

  *,
  ** {
    font-size: 16px;
  }

  /* The ui-components-library's Tailwind preflight zeroes margins and removes list
     markers globally; restore the browser defaults for authored content. */
  p,
  ul,
  ol,
  pre {
    margin: 1em 0;
  }

  li > ul,
  li > ol {
    margin: 0;
  }

  hr {
    margin: 0.5em 0;
  }

  ul {
    list-style: disc;
  }

  ol {
    list-style: decimal;
  }

  a {
    pointer-events: none;
    cursor: pointer;
    position: relative;

    &::after {
      content: "";
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      pointer-events: auto;
      cursor: pointer;
    }
  }

  pre {
    background-color: ${({ theme }) => theme.lightBackground};
    border-radius: 8px;
    padding: 16px;
    overflow-x: auto;
  }

  code {
    background-color: ${({ theme }) => theme.lightBackground};
    padding: 2px 4px;
    border-radius: 4px;
    font-family: "Fira Code", monospace;
  }

  pre code {
    background-color: transparent;
    padding: 0;
  }

  blockquote {
    border-left: 4px solid ${({ theme }) => theme.primaryBlue};
    margin: 16px 0;
    padding-left: 16px;
    color: ${({ theme }) => theme.secondaryText};
  }

  ul,
  ol {
    padding-left: 20px;
  }

  input[type="checkbox"] {
    margin-right: 8px;
    margin-top: 4px;
    accent-color: ${({ theme }) => theme.primaryBlue};
    cursor: default;
    vertical-align: top;
  }

  h1,
  h2,
  h3,
  h4,
  h5,
  h6 {
    color: ${({ theme }) => theme.primaryText};
    margin: 16px 0 8px 0;
    line-height: 1.3;
  }

  h1 {
    font-size: 2em;
    font-weight: 700;
  }

  h2 {
    font-size: 1.5em;
    font-weight: 600;
  }

  h3 {
    font-size: 1.25em;
    font-weight: 600;
  }

  h4 {
    font-size: 1.125em;
    font-weight: 600;
  }

  h5 {
    font-size: 1em;
    font-weight: 600;
  }

  h6 {
    font-size: 0.875em;
    font-weight: 600;
  }

  pre {
    color: ${({ theme }) => theme.primaryText};
  }

  pre code {
    color: inherit;
  }

  code {
    color: ${({ theme }) => theme.primaryText};
  }

  table {
    border-collapse: collapse;
    width: 100%;
    margin: 16px 0;
    border: 1px solid ${({ theme }) => theme.stroke};
  }

  th,
  td {
    border: 1px solid ${({ theme }) => theme.stroke};
    padding: 8px 12px;
    text-align: left;
  }

  th {
    background-color: ${({ theme }) => theme.lightBackground};
    color: ${({ theme }) => theme.primaryText};
    font-weight: 600;
  }

  td {
    color: ${({ theme }) => theme.primaryText};
  }

  tbody tr:nth-child(even) {
    background-color: ${({ theme }) => theme.lightGrey};
  }

  details {
    border: 1px solid ${({ theme }) => theme.stroke};
    border-radius: 8px;
    padding: 8px 12px;
    margin: 16px 0;
    background-color: ${({ theme }) => theme.lightBackground};
  }

  summary {
    font-weight: 600;
    cursor: pointer;
    color: ${({ theme }) => theme.primaryText};
    padding: 4px 0;
    outline: none;
  }

  summary:hover {
    color: ${({ theme }) => theme.primaryBlue};
  }

  details[open] summary {
    margin-bottom: 8px;
    border-bottom: 1px solid ${({ theme }) => theme.stroke};
    padding-bottom: 8px;
  }

  u {
    text-decoration: underline;
    text-decoration-color: ${({ theme }) => theme.primaryText};
  }

  del,
  s {
    text-decoration: line-through;
    text-decoration-color: ${({ theme }) => theme.secondaryText};
  }

  mark {
    background-color: ${({ theme }) => theme.warning};
    color: ${({ theme }) => theme.primaryText};
    padding: 2px 4px;
    border-radius: 2px;
  }

  sub,
  sup {
    font-size: 0.75em;
    line-height: 0;
    position: relative;
    vertical-align: baseline;
  }

  sup {
    top: -0.5em;
  }

  sub {
    bottom: -0.25em;
  }

  kbd {
    background-color: ${({ theme }) => theme.lightBackground};
    border: 1px solid ${({ theme }) => theme.stroke};
    border-radius: 4px;
    box-shadow: 0 1px 1px ${({ theme }) => theme.stroke};
    color: ${({ theme }) => theme.primaryText};
    font-family: "Fira Code", monospace;
    font-size: 0.875em;
    padding: 2px 6px;
  }

  abbr {
    text-decoration: underline dotted;
    cursor: help;
  }
`;

interface IMarkdownRenderer {
  content: string;
  className?: string;
}

const MarkdownRenderer: React.FC<IMarkdownRenderer> = ({ content, className }) => {
  const [isWarningOpen, setIsWarningOpen] = useState(false);
  const [pendingOriginalUrl, setPendingOriginalUrl] = useState("");
  const [pendingSanitizedUrl, setPendingSanitizedUrl] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  const handleExternalLink = useCallback((originalUrl: string, sanitizedUrl: string) => {
    setPendingOriginalUrl(originalUrl);
    setPendingSanitizedUrl(sanitizedUrl);
    setIsWarningOpen(true);
  }, []);

  const handleConfirmNavigation = useCallback(() => {
    if (pendingSanitizedUrl) {
      window.open(pendingSanitizedUrl, "_blank", "noopener,noreferrer");
    }
    setIsWarningOpen(false);
    setPendingOriginalUrl("");
    setPendingSanitizedUrl("");
  }, [pendingSanitizedUrl]);

  const handleCancelNavigation = useCallback(() => {
    setIsWarningOpen(false);
    setPendingOriginalUrl("");
    setPendingSanitizedUrl("");
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleClick = (event: Event) => {
      const target = event.target as HTMLElement;

      if (!container.contains(target)) {
        return;
      }

      const linkElement = target.closest("a") as HTMLAnchorElement | null;

      if (linkElement) {
        const originalUrl = linkElement.getAttribute("href") || linkElement.href;
        const sanitizedUrl = originalUrl ? sanitizeHref(originalUrl) : "";
        if (sanitizedUrl && isExternalLink(originalUrl)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          handleExternalLink(originalUrl, sanitizedUrl);
        }
      }
    };

    // A middle click opens the link from auxclick, not click.
    const handleAuxClick = (event: MouseEvent) => {
      if (event.button === 1) handleClick(event);
    };

    container.addEventListener("click", handleClick, true);
    container.addEventListener("auxclick", handleAuxClick, true);

    return () => {
      container.removeEventListener("click", handleClick, true);
      container.removeEventListener("auxclick", handleAuxClick, true);
    };
    // content: the container only exists once there is content to render.
  }, [handleExternalLink, content]);

  if (typeof content !== "string" || content.trim() === "") {
    return null;
  }

  return (
    <>
      <MarkdownContainer ref={containerRef} className={className} role="region" aria-label="Markdown content">
        <ExternalImageContext.Provider value={handleExternalLink}>
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[
              //@ts-expect-error rehype-raw and react-markdown Pluggable type seem to mismatch, but runtime is correct.
              rehypeRaw,
              [
                rehypeSanitize,
                {
                  ...defaultSchema,
                  tagNames: [
                    "p",
                    "br",
                    "hr",
                    "h1",
                    "h2",
                    "h3",
                    "h4",
                    "h5",
                    "h6",
                    "ul",
                    "ol",
                    "li",
                    "strong",
                    "b",
                    "em",
                    "i",
                    "u",
                    "del",
                    "s",
                    "mark",
                    "small",
                    "sub",
                    "sup",
                    "code",
                    "pre",
                    "kbd",
                    "samp",
                    "var",
                    "a",
                    "img",
                    "table",
                    "thead",
                    "tbody",
                    "tfoot",
                    "tr",
                    "th",
                    "td",
                    "caption",
                    "blockquote",
                    "div",
                    "span",
                    "section",
                    "article",
                    "aside",
                    "nav",
                    "main",
                    "header",
                    "footer",
                    "details",
                    "summary",
                    "abbr",
                    "cite",
                    "dfn",
                    "time",
                    "address",
                  ],
                  attributes: {
                    ...(defaultSchema?.attributes ?? {}),
                    // Size attributes on any tag can stretch the page past the browser's maximum height.
                    "*": (defaultSchema?.attributes?.["*"] ?? []).filter(
                      (attribute) => !["height", "width", "size"].includes(String(attribute))
                    ),
                    a: ["href", "title", "target", "rel"],
                    img: ["src", "alt", "title", "width", "height"],
                    th: ["scope", "colspan", "rowspan"],
                    td: ["colspan", "rowspan"],
                    details: ["open"],
                    time: ["dateTime"],
                    abbr: ["title"],
                  },
                },
              ],
            ]}
            components={{
              a: MarkdownLink,
              img: MarkdownImg,
            }}
          >
            {content}
          </ReactMarkdown>
        </ExternalImageContext.Provider>
      </MarkdownContainer>
      <ExternalLinkWarning
        isOpen={isWarningOpen}
        sanitizedUrl={pendingSanitizedUrl}
        originalUrl={pendingOriginalUrl}
        onConfirm={handleConfirmNavigation}
        onCancel={handleCancelNavigation}
      />
    </>
  );
};

export default MarkdownRenderer;
