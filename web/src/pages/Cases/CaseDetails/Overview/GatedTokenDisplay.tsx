import React, { useState } from "react";
import styled, { css } from "styled-components";

import NewTabIcon from "svgs/icons/new-tab.svg";

import { useCheckedImage } from "hooks/useCheckedImage";
import { shortenAddress } from "utils/shortenAddress";

import { getAddressExplorerLink } from "src/utils";

import { landscapeStyle } from "styles/landscapeStyle";
import { responsiveSize } from "styles/responsiveSize";

import { ExternalLink } from "components/ExternalLink";
import { StyledSkeleton } from "components/StyledSkeleton";
import WithHelpTooltip from "components/WithHelpTooltip";

const Wrapper = styled.div`
  display: flex;
  flex-direction: column;
  gap: 12px;
`;

const Badge = styled.span`
  width: fit-content;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 300px;
  background-color: ${({ theme }) => theme.mediumBlue};
  color: ${({ theme }) => theme.primaryBlue};
  font-size: 12px;
  font-weight: 500;
`;

const CardContainer = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid ${({ theme }) => theme.stroke};
  background-color: ${({ theme }) => theme.whiteBackground};

  ${landscapeStyle(
    () => css`
      flex-direction: row;
      gap: ${responsiveSize(16, 24)};
    `
  )}
`;

const ImageContainer = styled.div`
  width: 120px;
  height: 120px;
  min-width: 120px;
  border-radius: 12px;
  overflow: hidden;
  background-color: ${({ theme }) => theme.lightBlue};
  display: flex;
  align-items: center;
  justify-content: center;

  ${landscapeStyle(
    () => css`
      width: 100px;
      height: 100px;
      min-width: 100px;
    `
  )}
`;

const NFTImage = styled.img`
  width: 100%;
  height: 100%;
  object-fit: cover;
`;

const PlaceholderText = styled.span`
  font-size: 32px;
  color: ${({ theme }) => theme.secondaryText};
`;

const InfoSection = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: center;

  ${landscapeStyle(
    () => css`
      align-items: flex-start;
    `
  )}
`;

const TokenName = styled.span`
  font-size: 14px;
  font-weight: 600;
  color: ${({ theme }) => theme.primaryText};
  text-align: center;
  margin-bottom: 4px;

  ${landscapeStyle(
    () => css`
      font-size: 16px;
    `
  )}
`;

const TokenSymbolLabel = styled.span`
  font-size: 14px;
  color: ${({ theme }) => theme.secondaryText};
`;

const StyledNewTabIcon = styled(NewTabIcon)`
  margin-bottom: 4px;
  path {
    fill: ${({ theme }) => theme.primaryBlue};
  }
  :hover {
    path {
      fill: ${({ theme }) => theme.secondaryBlue};
    }
  }
`;

const SkeletonImage = styled(StyledSkeleton)`
  width: 120px;
  height: 120px;
  border-radius: 12px;
`;

interface IGatedTokenDisplay {
  isERC721: boolean;
  tokenAddress: string | null;
  tokenName: string | null;
  tokenSymbol: string | null;
  imageUri: string | null;
  nftName: string | null;
  isLoading: boolean;
}
const GatedTokenDisplay: React.FC<IGatedTokenDisplay> = ({
  isERC721,
  tokenAddress,
  tokenName,
  tokenSymbol,
  imageUri,
  nftName,
  isLoading,
}) => {
  const [imgError, setImgError] = useState(false);
  const isDataUri = imageUri?.toLowerCase().startsWith("data:") ?? false;
  const checked = useCheckedImage(isERC721 && !isDataUri ? imageUri : null);
  const checkedSrc = checked.status === "ready" ? checked.src : null;
  const imageSrc = isDataUri ? imageUri : checkedSrc;

  if (isLoading) {
    return (
      <Wrapper>
        <Badge>Token Gated</Badge>
        <CardContainer>
          <SkeletonImage />
          <InfoSection>
            <StyledSkeleton width={140} />
            <StyledSkeleton width={80} />
          </InfoSection>
        </CardContainer>
      </Wrapper>
    );
  }

  if (!tokenAddress) return null;

  const displayName = nftName || tokenName || "Unknown Token";
  const truncatedAddress = shortenAddress(tokenAddress);

  // A render function: a component declared here remounts on every render and loops through the ref.
  const renderTokenImg = () => {
    if (isERC721 && imageSrc && !imgError) {
      return (
        <ImageContainer ref={checked.ref}>
          <NFTImage src={imageSrc} alt={nftName || displayName} onError={() => setImgError(true)} loading="lazy" />
        </ImageContainer>
      );
    } else if (isERC721) {
      return (
        <ImageContainer ref={checked.ref}>
          <PlaceholderText>🖼️</PlaceholderText>
        </ImageContainer>
      );
    }
    return null;
  };

  return (
    <Wrapper>
      <WithHelpTooltip
        tooltipMsg={`Jurors must hold the required ${isERC721 ? "NFT" : "token"} to be eligible for this case.`}
      >
        <Badge>Token Gated</Badge>
      </WithHelpTooltip>
      <CardContainer>
        {renderTokenImg()}
        <InfoSection>
          <TokenName>{displayName}</TokenName>
          {tokenSymbol ? <TokenSymbolLabel>${tokenSymbol}</TokenSymbolLabel> : null}
          {tokenAddress ? (
            <ExternalLink to={getAddressExplorerLink(tokenAddress)} target="_blank" rel="noopener noreferrer">
              {truncatedAddress} <StyledNewTabIcon />
            </ExternalLink>
          ) : null}
        </InfoSection>
      </CardContainer>
    </Wrapper>
  );
};

export default GatedTokenDisplay;
