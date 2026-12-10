import React, { useState } from "react";
import styled from "styled-components";

import { useTranslation } from "react-i18next";

import { getSafeNavigationUrl } from "utils/urlValidation";

import ExternalLinkWarning from "components/ExternalLinkWarning";

const LinkButton = styled.button`
  all: unset;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  color: ${({ theme }) => theme.primaryBlue};
  overflow-wrap: anywhere;

  &:focus-visible {
    outline: 2px solid ${({ theme }) => theme.primaryBlue};
    outline-offset: 2px;
  }
`;

const UnverifiedText = styled.span`
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  color: ${({ theme }) => theme.secondaryText};
  overflow-wrap: anywhere;
  user-select: text;
`;

const PREVIEW_CHARS = 120;
const EXPANDED_CHARS = 10_000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

interface IUnverifiedLink {
  /** A stored reference that `getIpfsUrl` did not accept. */
  value?: unknown;
  children?: React.ReactNode;
}

/** A stored link not on the IPFS gateway: https opens through the external-link warning, anything else is text. */
const UnverifiedLink: React.FC<IUnverifiedLink> = ({ value, children }) => {
  const { t } = useTranslation();
  const [isWarningOpen, setIsWarningOpen] = useState(false);
  const [expandedValue, setExpandedValue] = useState<unknown>(null);
  if (typeof value !== "string" || !/\S/.test(value)) return null;

  const isExpanded = expandedValue === value;
  const raw = value.trim();
  const safeUrl = getSafeNavigationUrl(value);
  if (!safeUrl) {
    return (
      <UnverifiedText>
        {children}
        <span>{`(${t("misc.link_not_verified")} ${clip(value, isExpanded ? EXPANDED_CHARS : PREVIEW_CHARS)})`}</span>
        {!isExpanded && value.length > PREVIEW_CHARS ? (
          <LinkButton type="button" onClick={() => setExpandedValue(value)}>
            {t("misc.show_full_link")}
          </LinkButton>
        ) : null}
        <LinkButton type="button" onClick={() => navigator.clipboard?.writeText(value).catch(() => {})}>
          {t("misc.copy_link")}
        </LinkButton>
      </UnverifiedText>
    );
  }

  return (
    <>
      <LinkButton type="button" onClick={() => setIsWarningOpen(true)}>
        {children}
      </LinkButton>
      <ExternalLinkWarning
        isOpen={isWarningOpen}
        sanitizedUrl={safeUrl}
        originalUrl={raw}
        onConfirm={() => {
          window.open(safeUrl, "_blank", "noopener,noreferrer");
          setIsWarningOpen(false);
        }}
        onCancel={() => setIsWarningOpen(false)}
      />
    </>
  );
};

export default UnverifiedLink;
