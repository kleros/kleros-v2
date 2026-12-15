import React, { useState } from "react";

import { sanitizeHref } from "utils/urlValidation";

import ExternalLinkWarning from "components/ExternalLinkWarning";

const FILE_LINKS = ".annotationLayer a[href], #md-renderer a[href]";
const MIDDLE_BUTTON = 1;

interface IPendingLink {
  originalUrl: string;
  destination: string;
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
    if (!sanitizeHref(link.href)) return;
    setPendingLink({ originalUrl: link.getAttribute("href") ?? link.href, destination: link.href });
  };

  const handleAuxClick = (event: React.MouseEvent) => {
    if (event.button === MIDDLE_BUTTON) warnBeforeLeaving(event);
  };

  const openPendingLink = () => {
    if (pendingLink) window.open(pendingLink.destination, "_blank", "noopener,noreferrer");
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
        sanitizedUrl={pendingLink?.destination ?? ""}
        onConfirm={openPendingLink}
        onCancel={() => setPendingLink(null)}
      />
    </>
  );
};

export default OutsideLinkGuard;
