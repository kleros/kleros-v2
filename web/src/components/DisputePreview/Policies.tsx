import React from "react";
import styled, { css } from "styled-components";

import { useTranslation } from "react-i18next";
import { useParams } from "react-router-dom";

import PaperclipIcon from "svgs/icons/paperclip.svg";
import PolicyIcon from "svgs/icons/policy.svg";

import { getIpfsUrl } from "utils/getIpfsUrl";
import { isUndefined } from "utils/index";

import { hoverShortTransitionTiming } from "styles/commonStyles";
import { landscapeStyle } from "styles/landscapeStyle";

import { InternalLink } from "components/InternalLink";
import UnverifiedLink from "components/UnverifiedLink";

const Container = styled.div`
  display: flex;
  align-items: center;
  flex-direction: row;
  flex-wrap: wrap;
  gap: 12px 16px;
  padding: 12px 16px 20px;
  background-color: ${({ theme }) => theme.mediumBlue};

  ${landscapeStyle(
    () => css`
      padding: 20px 32px;
    `
  )}
`;

const StyledP = styled.p`
  font-size: 14px;
  margin: 0;
  color: ${({ theme }) => theme.primaryBlue};
`;

const StyledPolicyIcon = styled(PolicyIcon)`
  width: 16px;
  fill: ${({ theme }) => theme.primaryBlue};
`;

const StyledPaperclipIcon = styled(PaperclipIcon)`
  width: 16px;
  fill: ${({ theme }) => theme.primaryBlue};
`;

const StyledInternalLink = styled(InternalLink)`
  ${hoverShortTransitionTiming}
  display: flex;
  gap: 4px;

  &:hover {
    svg {
      fill: ${({ theme }) => theme.secondaryBlue};
    }
  }
`;

type Attachment = {
  label?: string;
  uri: string;
};
interface IPolicies {
  disputePolicyURI?: string;
  courtId?: string;
  attachment?: Attachment;
}

export const Policies: React.FC<IPolicies> = ({ disputePolicyURI, courtId, attachment }) => {
  const { id } = useParams();
  const { t } = useTranslation();
  const attachmentUrl = attachment?.uri ? getIpfsUrl(attachment.uri) : null;
  const disputePolicyUrl = disputePolicyURI ? getIpfsUrl(disputePolicyURI) : null;

  return (
    <Container>
      <StyledP>{t("misc.policy_documents")}</StyledP>
      {attachmentUrl ? (
        <StyledInternalLink to={`/attachment/?disputeId=${id}&title=misc.case_policy&url=${attachmentUrl}`}>
          <StyledPaperclipIcon />
          {attachment?.label ?? t("misc.attachment")}
        </StyledInternalLink>
      ) : (
        <UnverifiedLink value={attachment?.uri}>
          <StyledPaperclipIcon />
          {attachment?.label ?? t("misc.attachment")}
        </UnverifiedLink>
      )}
      {disputePolicyUrl ? (
        <StyledInternalLink to={`/attachment/?disputeId=${id}&title=misc.dispute_policy&url=${disputePolicyUrl}`}>
          <StyledPolicyIcon />
          {t("misc.dispute_policy")}
        </StyledInternalLink>
      ) : (
        <UnverifiedLink value={disputePolicyURI}>
          <StyledPolicyIcon />
          {t("misc.dispute_policy")}
        </UnverifiedLink>
      )}
      {isUndefined(courtId) ? null : (
        <StyledInternalLink to={`/courts/${courtId}/policy?section=description`}>
          <StyledPolicyIcon />
          {t("misc.court_policy")}
        </StyledInternalLink>
      )}
    </Container>
  );
};
