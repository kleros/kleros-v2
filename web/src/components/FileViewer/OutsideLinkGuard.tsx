import React, { useState } from "react";

import { sanitizeHref } from "utils/urlValidation";

import ExternalLinkWarning from "components/ExternalLinkWarning";

const FILE_LINKS = ".annotationLayer a[href], #md-renderer a[href]";
const MIDDLE_BUTTON = 1;

interface IPendingLink {
  originalUrl: string;
  sanitizedUrl: string;
}

const getOutsideLink = (target: EventTarget): HTMLAnchorElement | null => {
  const link = (target as Element).closest<HTMLAnchorElement>(FILE_LINKS);
  const href = link?.getAttribute("href");
  if (!link || !href || href.startsWith("#")) return null;
  return ["http:", "https:"].includes(link.protocol) ? link : null;
};

const OutsideLinkGuard: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [pendingLink, setPendingLink] = useState<IPendingLink | null>(null);

  const warnBeforeLeaving = (event: React.MouseEvent) => {
    const link = getOutsideLink(event.target);
    if (!link) return;

    event.preventDefault();
    event.stopPropagation();
    const sanitizedUrl = sanitizeHref(link.href);
    if (sanitizedUrl) setPendingLink({ originalUrl: link.getAttribute("href") ?? link.href, sanitizedUrl });
  };

  const handleAuxClick = (event: React.MouseEvent) => {
    if (event.button === MIDDLE_BUTTON) warnBeforeLeaving(event);
  };

  const openPendingLink = () => {
    if (pendingLink) window.open(pendingLink.sanitizedUrl, "_blank", "noopener,noreferrer");
    setPendingLink(null);
  };

  return (
    <>
      <div onClickCapture={warnBeforeLeaving} onAuxClickCapture={handleAuxClick}>
        {children}
      </div>
      <ExternalLinkWarning
        isOpen={pendingLink !== null}
        originalUrl={pendingLink?.originalUrl ?? ""}
        sanitizedUrl={pendingLink?.sanitizedUrl ?? ""}
        onConfirm={openPendingLink}
        onCancel={() => setPendingLink(null)}
      />
    </>
  );
};

export default OutsideLinkGuard;
