import React, { useEffect, useState } from "react";
import styled from "styled-components";

import { useTranslation } from "react-i18next";

import { useCheckedImage } from "hooks/useCheckedImage";
import { toGatewayUrl } from "utils/imageGuard";
import { getSafeNavigationUrl } from "utils/urlValidation";

const Placeholder = styled.span`
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border: 1px dashed ${({ theme }) => theme.stroke};
  border-radius: 4px;
  color: ${({ theme }) => theme.secondaryText};
  overflow-wrap: anywhere;
`;

const PlaceholderButton = styled.button`
  all: unset;
  cursor: pointer;
  &:focus-visible {
    outline: 2px solid ${({ theme }) => theme.primaryBlue};
    outline-offset: 2px;
  }
  color: ${({ theme }) => theme.primaryBlue};
  overflow-wrap: anywhere;
`;

const StyledImg = styled.img`
  max-width: 100%;
  max-height: 600px;
  object-fit: contain;
`;

interface IMarkdownImage {
  src?: string;
  alt?: string;
  title?: string;
  width?: string | number;
  height?: string | number;
  onExternalImage: (originalUrl: string, sanitizedUrl: string) => void;
}

/** Shows markdown images after a size check. A failed image becomes a placeholder with a link. */
const MarkdownImage: React.FC<IMarkdownImage> = ({ src, alt, title, width, height, onExternalImage }) => {
  const { t } = useTranslation();
  const gatewayUrl = toGatewayUrl(src);
  const externalUrl = !gatewayUrl && src ? getSafeNavigationUrl(src) : undefined;
  const image = useCheckedImage(gatewayUrl ?? externalUrl ?? null);
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);

  if (image.status === "ready" && !broken)
    return (
      <StyledImg
        ref={image.ref}
        src={image.src}
        alt={alt ?? ""}
        onError={() => setBroken(true)}
        {...{ title, width, height }}
      />
    );

  if (gatewayUrl) {
    if (image.status === "loading")
      return (
        <Placeholder ref={image.ref} role="status">
          {alt}
        </Placeholder>
      );
    return (
      <Placeholder ref={image.ref}>
        {t("misc.image_not_shown")}{" "}
        <a href={gatewayUrl} target="_blank" rel="noopener noreferrer">
          {alt || gatewayUrl}
        </a>
      </Placeholder>
    );
  }

  if (src && externalUrl) {
    return (
      <Placeholder ref={image.ref}>
        {alt}
        <PlaceholderButton type="button" title={externalUrl} onClick={() => onExternalImage(src, externalUrl)}>
          {t("misc.image_from_host", { host: new URL(externalUrl).host })}
        </PlaceholderButton>
      </Placeholder>
    );
  }

  return alt ? <Placeholder>{alt}</Placeholder> : null;
};

export default MarkdownImage;
