import React, { useState } from "react";
import styled from "styled-components";

const UnverifiedText = styled.span`
  overflow-wrap: anywhere;
  user-select: text;
`;

const PREVIEW_CHARS = 120;
const EXPANDED_CHARS = 10_000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Shows a stored link that is not on the IPFS gateway as plain text. This app has no external-link warning. */
const UnverifiedLink: React.FC<{ value?: unknown }> = ({ value }) => {
  const [isExpanded, setIsExpanded] = useState(false);
  if (typeof value !== "string" || !/\S/.test(value)) return null;

  return (
    <UnverifiedText>
      Link could not be verified: {clip(value, isExpanded ? EXPANDED_CHARS : PREVIEW_CHARS)}{" "}
      {!isExpanded && value.length > PREVIEW_CHARS ? (
        <button type="button" onClick={() => setIsExpanded(true)}>
          Show full link
        </button>
      ) : null}{" "}
      <button type="button" onClick={() => navigator.clipboard?.writeText(value).catch(() => {})}>
        Copy link
      </button>
    </UnverifiedText>
  );
};

export default UnverifiedLink;
