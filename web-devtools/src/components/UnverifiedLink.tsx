import React from "react";
import styled from "styled-components";

const UnverifiedText = styled.span`
  overflow-wrap: anywhere;
  user-select: text;
`;

/** Shows a stored link that is not on the IPFS gateway as plain text. This app has no external-link warning. */
const UnverifiedLink: React.FC<{ value?: string | null }> = ({ value }) => {
  const raw = value?.trim();
  return raw ? <UnverifiedText>Link could not be verified: {raw}</UnverifiedText> : null;
};

export default UnverifiedLink;
