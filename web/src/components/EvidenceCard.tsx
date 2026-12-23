import React, { useMemo } from "react";
import styled, { css } from "styled-components";

import { useTranslation } from "react-i18next";
import { useParams } from "react-router-dom";
import { Hash } from "viem";

import { Card } from "@kleros/ui-components-library";

import AttachmentIcon from "svgs/icons/attachment.svg";

import { formatDate } from "utils/date";
import { getIpfsUrl } from "utils/getIpfsUrl";

import { type Evidence } from "src/graphql/graphql";
import { getTxnExplorerLink, isUndefined } from "src/utils";

import { hoverShortTransitionTiming } from "styles/commonStyles";
import { landscapeStyle } from "styles/landscapeStyle";
import { responsiveSize } from "styles/responsiveSize";

import JurorLink from "components/JurorLink";

import { ExternalLink } from "./ExternalLink";
import { InternalLink } from "./InternalLink";
import MarkdownRenderer from "./MarkdownRenderer";
import UnverifiedLink from "./UnverifiedLink";

const StyledCard = styled(Card)`
  width: 100%;
  height: auto;
`;

const TopContent = styled.div`
  display: flex;
  flex-direction: column;
  padding: 16px;
  gap: 4px;
  overflow-wrap: break-word;

  > * {
    overflow-wrap: break-word;
    margin: 0;
  }
  p {
    margin: 0;
  }
  h3 {
    display: inline-block;
    margin: 0;
  }

  ${landscapeStyle(
    () => css`
      padding: 20px 24px;
    `
  )}
`;

const IndexAndName = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 5px;
`;

const Index = styled.p`
  display: inline-block;
  color: ${({ theme }) => theme.secondaryText};
`;

const ReactMarkdownWrapper = styled.div``;

const BottomShade = styled.div`
  background-color: ${({ theme }) => theme.lightBlue};
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  padding: 16px;
  > * {
    flex-basis: 1;
    flex-shrink: 0;
    margin: 0;
  }

  ${landscapeStyle(
    () => css`
      padding: 12px 24px;
    `
  )}
`;

const BottomLeftContent = styled.div`
  display: flex;
  gap: 8px;
  flex-direction: column;

  ${landscapeStyle(
    () => css`
      flex-direction: row;
      align-items: center;
      justify-content: center;
      gap: 0 12px;

      & > *:not(:last-child) {
        margin-bottom: 0;
      }
    `
  )}
`;

const ExternalLinkHoverStyle = css`
  :hover {
    text-decoration: underline;
    color: ${({ theme }) => theme.primaryBlue};
    cursor: pointer;
  }
  :hover {
    label {
      text-decoration: underline;
      color: ${({ theme }) => theme.primaryBlue};
      cursor: pointer;
    }
  }
`;

const StyledExternalLink = styled(ExternalLink)`
  ${ExternalLinkHoverStyle}
`;

const DesktopText = styled.span`
  display: none;
  ${landscapeStyle(
    () => css`
      display: inline;
    `
  )}
`;

const MobileText = styled.span`
  ${landscapeStyle(
    () => css`
      display: none;
    `
  )}
`;

const StyledInternalLink = styled(InternalLink)`
  ${hoverShortTransitionTiming}
  display: flex;
  gap: ${responsiveSize(5, 6)};
  > svg {
    width: 16px;
    fill: ${({ theme }) => theme.primaryBlue};
  }

  :hover svg {
    fill: ${({ theme }) => theme.secondaryBlue};
  }
`;

const FileLinkContainer = styled.div`
  margin-left: auto;

  svg {
    width: 16px;
  }
`;

const StyledJurorInternalLink = styled(InternalLink)`
  label {
    color: ${({ theme }) => theme.primaryText};
  }

  :hover {
    label {
      cursor: pointer;
      color: ${({ theme }) => theme.secondaryBlue};
    }
  }

  svg {
    display: none;
  }
`;

const AttachedFileText: React.FC = () => {
  const { t } = useTranslation();

  return (
    <>
      <DesktopText>{t("misc.view_attached_file")}</DesktopText>
      <MobileText>{t("misc.file")}</MobileText>
    </>
  );
};

interface IEvidenceCard extends Pick<Evidence, "evidence" | "name" | "description" | "fileURI"> {
  sender?: string;
  index?: number;
  transactionHash?: Hash;
  timestamp?: string;
}

const EvidenceCard: React.FC<IEvidenceCard> = ({
  evidence,
  sender,
  index,
  timestamp,
  transactionHash,
  name,
  description,
  fileURI,
}) => {
  const { i18n } = useTranslation();
  const { id } = useParams();
  const hasFile = typeof fileURI === "string" && fileURI.trim() !== "" && fileURI !== "-";
  const fileUrl = hasFile && fileURI ? getIpfsUrl(fileURI) : null;
  const profileLink = `/profile/stakes/1?address=${sender}`;

  const transactionExplorerLink = useMemo(() => {
    if (isUndefined(transactionHash)) return undefined;
    return getTxnExplorerLink(transactionHash);
  }, [transactionHash]);

  return (
    <StyledCard>
      <TopContent dir="auto">
        <IndexAndName>
          {isUndefined(index) ? null : <Index>#{index}. </Index>}
          <h3>{name}</h3>
        </IndexAndName>
        {name && description ? (
          <ReactMarkdownWrapper dir="auto">
            <MarkdownRenderer content={description} />
          </ReactMarkdownWrapper>
        ) : (
          <ReactMarkdownWrapper dir="auto">
            <MarkdownRenderer content={evidence} />
          </ReactMarkdownWrapper>
        )}
      </TopContent>
      <BottomShade>
        <BottomLeftContent>
          {isUndefined(sender) ? null : (
            <StyledJurorInternalLink to={profileLink}>
              <JurorLink address={sender} />
            </StyledJurorInternalLink>
          )}
          {isUndefined(timestamp) || isUndefined(transactionExplorerLink) ? null : (
            <StyledExternalLink to={transactionExplorerLink} rel="noopener noreferrer" target="_blank">
              <label>{formatDate(Number(timestamp), true, i18n.language)}</label>
            </StyledExternalLink>
          )}
        </BottomLeftContent>
        {fileUrl ? (
          <FileLinkContainer>
            <StyledInternalLink to={`/attachment/?disputeId=${id}&title=misc.evidence_file&url=${fileUrl}`}>
              <AttachmentIcon />
              <AttachedFileText />
            </StyledInternalLink>
          </FileLinkContainer>
        ) : hasFile ? (
          <FileLinkContainer>
            <UnverifiedLink value={fileURI}>
              <AttachmentIcon />
              <AttachedFileText />
            </UnverifiedLink>
          </FileLinkContainer>
        ) : null}
      </BottomShade>
    </StyledCard>
  );
};

export default EvidenceCard;
