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

interface IUnverifiedLink {
  /** A stored reference that `getIpfsUrl` did not accept. */
  value?: string | null;
  children: React.ReactNode;
}

/** A stored link not on the IPFS gateway: https opens through the external-link warning, anything else is text. */
const UnverifiedLink: React.FC<IUnverifiedLink> = ({ value, children }) => {
  const { t } = useTranslation();
  const [isWarningOpen, setIsWarningOpen] = useState(false);
  const raw = value?.trim();
  if (!raw) return null;

  const safeUrl = getSafeNavigationUrl(raw);
  if (!safeUrl) {
    return (
      <UnverifiedText>
        {children}
        <span>{`(${t("misc.link_not_verified")} ${raw})`}</span>
      </UnverifiedText>
    );
  }

  return (
    <>
      <LinkButton type="button" title={safeUrl} onClick={() => setIsWarningOpen(true)}>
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
