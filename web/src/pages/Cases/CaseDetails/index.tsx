import React from "react";
import styled from "styled-components";

import { useTranslation } from "react-i18next";
import { Route, Routes, useParams, Navigate } from "react-router-dom";
import type { Address } from "viem";

import { Card } from "@kleros/ui-components-library";

import { Periods } from "consts/periods";
import { ClassicAppealProvider } from "hooks/useClassicAppealContext";
import { VotingContextProvider } from "hooks/useVotingContext";

import { useDisputeDetailsQuery } from "queries/useDisputeDetailsQuery";

import { responsiveSize } from "styles/responsiveSize";

import CaseStarButton from "components/CaseStarButton";
import ScrollTop from "components/ScrollTop";

import Appeal from "./Appeal";
import Evidence from "./Evidence";
import MaintenanceButtons from "./MaintenanceButtons";
import Overview from "./Overview";
import Tabs from "./Tabs";
import Timeline from "./Timeline";
import Voting from "./Voting";

const Container = styled.div``;

const StyledCard = styled(Card)`
  width: 100%;
  height: auto;
  min-height: 100px;
  border-radius: 0 0 3px 3px;
`;

const HeaderContainer = styled.div`
  width: 100%;
  display: flex;
  align-items: center;
  margin-top: -2px;
  margin-bottom: ${responsiveSize(16, 32)};
`;

const Header = styled.h1`
  display: flex;
  font-size: ${responsiveSize(20, 24)};
  align-items: center;
  flex: 1;
  gap: ${responsiveSize(8, 12)};
  margin: 0;
`;

const CaseDetails: React.FC = () => {
  const { t } = useTranslation();
  const { id } = useParams();
  const { data } = useDisputeDetailsQuery(id);
  const dispute = data?.dispute;
  const currentPeriodIndex = (dispute ? Periods[dispute.period] : 0) as number;
  const arbitrable = dispute?.arbitrated.id as Address;

  return (
    <VotingContextProvider>
      <ClassicAppealProvider>
        <Container>
          <HeaderContainer>
            <Header>
              {t("misc.case")} #{id} {id ? <CaseStarButton id={id} /> : null}
            </Header>

            <MaintenanceButtons />
          </HeaderContainer>
          <Timeline {...{ currentPeriodIndex, dispute }} />
          <Tabs />
          <StyledCard>
            <Routes>
              <Route
                path="overview"
                element={
                  <Overview currentPeriodIndex={currentPeriodIndex} courtID={dispute?.court.id} {...{ arbitrable }} />
                }
              />
              <Route path="evidence" element={<Evidence {...{ arbitrable }} />} />
              <Route path="voting" element={<Voting {...{ arbitrable, currentPeriodIndex, dispute }} />} />
              <Route path="appeal" element={<Appeal {...{ currentPeriodIndex }} />} />
              <Route path="*" element={<Navigate to="overview" replace />} />
            </Routes>
          </StyledCard>
          <ScrollTop />
        </Container>
      </ClassicAppealProvider>
    </VotingContextProvider>
  );
};

export default CaseDetails;
