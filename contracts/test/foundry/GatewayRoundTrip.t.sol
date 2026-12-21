// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Test.sol";
import {HomeGateway} from "../../src/gateway/HomeGateway.sol";
import {ForeignGateway} from "../../src/gateway/ForeignGateway.sol";
import {IForeignGateway} from "../../src/gateway/interfaces/IForeignGateway.sol";
import {IHomeGateway} from "../../src/gateway/interfaces/IHomeGateway.sol";
import {GatewayLightbulb} from "../../src/gateway/mock/GatewayLightbulb.sol";
import {IArbitrableV2, IArbitratorV2} from "../../src/arbitration/interfaces/IArbitrableV2.sol";
import {IYaho} from "@kleros/veashi-sdk/contracts/interfaces/IYaho.sol";
import {Message} from "@kleros/veashi-sdk/contracts/interfaces/IMessage.sol";
import {GatewayHarness} from "./gateway/GatewayHarness.sol";
import "../../src/libraries/Constants.sol";

/// @dev A dispute and its ruling across both gateways: FG `createDispute` + `relayDispute` → (Yaru) HG `onMessage`
/// records it → HG `createReceivedDispute` creates it on KlerosCoreRuler → the ruler rules → HG `rule` → (Yaru) FG
/// `onMessage` records the ruling → FG `executeRuling` rules the arbitrable. Both legs are dispatched through a real
/// SDK Yaho to vouching reporters, and delivered with the dispatched message's own sender, threshold and adapters.
contract GatewayRoundTripTest is GatewayHarness {
    function test_roundTrip_selectedOracles() public {
        _roundTrip(abi.encode(uint256(MIRRORED_COURT), uint256(5)), false);
    }

    function test_roundTrip_defaultSelection() public {
        _roundTrip("", true);
    }

    /// @dev The ruler rejects the dispute, so it is never created: once the creation timeout has passed, the failure
    /// comes back over the dispute's oracles, the arbitrable is called back instead of ruled, and claims the juror fees
    /// it paid.
    function test_roundTrip_creationFailure() public {
        bytes memory extraData = abi.encode(uint256(MIRRORED_COURT), uint256(5));
        _breakRuler();
        uint256 homeBalance = address(homeGateway).balance;

        uint256 foreignDisputeID = _createDispute(extraData, _ids(0, 1), 2);
        (uint256 disputeMessageId, Message memory disputeMessage) = _relay(foreignDisputeID, extraData);
        bytes32 disputeHash = _disputeHash(foreignDisputeID, extraData);
        _deliver(homeYaru, foreignYaho, disputeMessageId, disputeMessage);
        // The automatic ruler rules inside `createDispute`, before the HomeGateway knows the dispute ID.
        vm.expectRevert(HomeGateway.DisputeDoesNotExist.selector);
        homeGateway.createReceivedDispute(abi.decode(disputeMessage.data, (IForeignGateway.DisputeMessage)));
        (uint256 messageId, Message memory message) = _sendCreationFailure(disputeHash);
        assertEq(address(homeGateway).balance, homeBalance, "nothing paid on the home chain");
        assertEq(message.sender, address(homeGateway), "failure sender");
        assertEq(message.receiver, address(foreignGateway), "failure receiver");
        assertEq(message.threshold, 2, "failure threshold");
        assertEq(message.data, abi.encode(disputeHash), "failure data");
        for (uint256 i = 0; i < NB_ORACLES; i++) {
            assertEq(address(message.adapters[i]), address(foreignAdapters[i]), "failure adapter");
            _assertReported(homeReporters[i], homeYaho, messageId, message);
        }

        _deliver(foreignYaru, homeYaho, messageId, message);
        assertEq(creationFailureCount, 0, "not called back on delivery");
        _executeRuling(foreignDisputeID);
        assertEq(creationFailureCount, 1, "called back");
        assertEq(lastFailedDisputeID, foreignDisputeID, "failed dispute");
        assertEq(rulingCount, 0, "not ruled");

        (, , , , , uint256 feesForJurors, ) = foreignGateway.disputeHashtoDisputeData(disputeHash);
        address beneficiary = makeAddr("beneficiary");
        foreignGateway.claimRefund(foreignDisputeID, beneficiary);
        assertEq(beneficiary.balance, feesForJurors, "juror fees refunded");
    }

    /// @dev The same with the GatewayLightbulb mock: the request is closed without switching the bulb, and anyone can
    /// claim the juror fees for its owner.
    function test_roundTrip_creationFailure_lightbulb() public {
        bytes memory extraData = abi.encode(uint256(MIRRORED_COURT), uint256(3));
        GatewayLightbulb lightbulb = new GatewayLightbulb(IForeignGateway(address(foreignGateway)), extraData, 0, "");
        address owner = makeAddr("owner");
        vm.deal(owner, 1 ether);
        uint256 cost = foreignGateway.arbitrationCost(extraData);
        vm.recordLogs();
        vm.prank(owner);
        uint256 disputeID = lightbulb.requestSwitch{value: cost}();
        (uint256 disputeMessageId, Message memory disputeMessage) = _dispatchedMessage(foreignYaho);

        bytes32 disputeHash = foreignGateway.disputeIDtoHash(disputeID);
        _deliver(homeYaru, foreignYaho, disputeMessageId, disputeMessage);
        (uint256 failureId, Message memory failure) = _sendCreationFailure(disputeHash);
        _deliver(foreignYaru, homeYaho, failureId, failure);
        vm.expectEmit(true, true, true, true, address(lightbulb));
        emit GatewayLightbulb.LightbulbRequestFailed(owner, disputeID);
        _executeRuling(disputeID);

        (address requestOwner, bool ruled, uint256 ruling) = lightbulb.requests(disputeID);
        assertEq(requestOwner, owner, "owner");
        assertTrue(ruled, "request closed");
        assertEq(ruling, 0, "no ruling");
        assertFalse(lightbulb.lightbulbIsOn(owner), "bulb not switched");

        (, , , , , uint256 feesForJurors, ) = foreignGateway.disputeHashtoDisputeData(disputeHash);
        uint256 ownerBalance = owner.balance;
        vm.prank(other);
        lightbulb.claimRefund(disputeID);
        assertEq(owner.balance, ownerBalance + feesForJurors, "owner refunded");
        vm.expectRevert(ForeignGateway.NoRefundPending.selector);
        lightbulb.claimRefund(disputeID);
    }

    /// @dev A lightbulb's own template reaches the court: the dispute message it relays through the ForeignGateway
    /// carries its template ID, its template URI and its dispute ID as the external dispute ID; the HomeGateway's
    /// `DisputeRequest` carries the template ID and URI, with that external dispute ID hashed with the foreign chain ID
    /// and the lightbulb's address, and its `CrossChainDisputeIncoming` the template ID. The template ID differs
    /// from the harness's `TEMPLATE_ID` and from 0, so a template that is dropped, or taken from elsewhere, fails.
    function test_roundTrip_lightbulb_carriesItsTemplate() public {
        uint256 templateId = 197;
        string memory templateUri = "/ipfs/lightbulb-template";
        bytes memory extraData = abi.encode(uint256(MIRRORED_COURT), uint256(3));
        GatewayLightbulb lightbulb = new GatewayLightbulb(
            IForeignGateway(address(foreignGateway)),
            extraData,
            templateId,
            templateUri
        );
        address owner = makeAddr("owner");
        vm.deal(owner, 1 ether);
        uint256 cost = foreignGateway.arbitrationCost(extraData);

        // Foreign chain: the dispute message Yaho dispatched.
        vm.recordLogs();
        vm.prank(owner);
        uint256 disputeID = lightbulb.requestSwitch{value: cost}();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 disputeMessageId;
        Message memory disputeMessage;
        for (uint256 i = 0; i < logs.length; i++) {
            Vm.Log memory log = logs[i];
            if (log.emitter == address(foreignYaho) && log.topics[0] == IYaho.MessageDispatched.selector) {
                disputeMessageId = uint256(log.topics[1]);
                disputeMessage = abi.decode(log.data, (Message));
            }
        }
        assertEq(disputeMessage.receiver, address(homeGateway), "dispute receiver");
        IForeignGateway.DisputeMessage memory message = abi.decode(
            disputeMessage.data,
            (IForeignGateway.DisputeMessage)
        );
        assertEq(message.foreignArbitrable, address(lightbulb), "message arbitrable");
        assertEq(message.foreignDisputeID, disputeID, "message dispute ID");
        assertEq(message.externalDisputeID, disputeID, "message external dispute ID");
        assertEq(message.templateId, templateId, "message template ID");
        assertEq(message.templateUri, templateUri, "message template URI");

        // Home chain: both court events of the created dispute carry the lightbulb's template ID.
        _deliver(homeYaru, foreignYaho, disputeMessageId, disputeMessage);
        uint256 foreignChainID = homeGateway.foreignChainID();
        uint256 homeDisputeID = ruler.getNextDisputeID();
        uint256 externalDisputeID = uint256(keccak256(abi.encodePacked(foreignChainID, address(lightbulb), disputeID)));
        vm.expectEmit(true, true, true, true, address(homeGateway));
        emit IArbitrableV2.DisputeRequest(
            IArbitratorV2(address(ruler)),
            homeDisputeID,
            externalDisputeID,
            templateId,
            templateUri
        );
        vm.expectEmit(true, true, true, true, address(homeGateway));
        emit IHomeGateway.CrossChainDisputeIncoming(
            IArbitratorV2(address(ruler)),
            foreignChainID,
            address(lightbulb),
            disputeID,
            homeDisputeID,
            templateId
        );
        vm.prank(other);
        assertEq(homeGateway.createReceivedDispute(message), homeDisputeID, "home dispute ID");
    }

    function _roundTrip(bytes memory _extraData, bool _defaultSelection) internal {
        uint256[] memory oracleIDs = _defaultSelection ? _ids(0) : _ids(0, 1);
        uint256 threshold = _defaultSelection ? 1 : 2;
        uint256 rulerCost = ruler.arbitrationCost(_extraData);

        // Foreign chain: the arbitrable pays the ruler's cost (no bridging cost is set) and relays the dispute.
        uint256 foreignDisputeID = _defaultSelection
            ? foreignGateway.createDispute{value: foreignGateway.arbitrationCost(_extraData)}(CHOICES, _extraData)
            : _createDispute(_extraData, oracleIDs, threshold);
        bytes32 disputeHash = _disputeHash(foreignDisputeID, _extraData);
        (, , , , , uint256 feesForJurors, ) = foreignGateway.disputeHashtoDisputeData(disputeHash);
        assertEq(feesForJurors, rulerCost, "foreign juror fees");

        (uint256 disputeMessageId, Message memory disputeMessage) = _relay(foreignDisputeID, _extraData);
        assertEq(disputeMessage.sender, address(foreignGateway), "dispute sender");
        assertEq(disputeMessage.receiver, address(homeGateway), "dispute receiver");
        assertEq(disputeMessage.threshold, threshold, "dispute threshold");
        assertEq(disputeMessage.adapters.length, oracleIDs.length, "dispute adapters");
        for (uint256 i = 0; i < oracleIDs.length; i++) {
            assertEq(address(disputeMessage.adapters[i]), address(homeAdapters[i]), "dispute adapter");
            _assertReported(foreignReporters[i], foreignYaho, disputeMessageId, disputeMessage);
        }

        // Home chain: Yaru delivers it under the same hash, then anyone has it created: the HomeGateway pays the ruler.
        uint256 homeBalance = address(homeGateway).balance;
        _deliver(homeYaru, foreignYaho, disputeMessageId, disputeMessage);
        HomeGateway.ReceivedDispute memory delivered = homeGateway.getReceivedDispute(disputeHash);
        assertEq(delivered.receivedAt, block.timestamp, "received");
        assertFalse(delivered.created, "not created on delivery");
        assertEq(address(homeGateway).balance, homeBalance, "nothing paid on delivery");
        uint256 homeDisputeID = _createOnHome(disputeMessage);

        assertEq(homeGateway.disputeHashToHomeID(disputeHash), homeDisputeID, "home dispute ID");
        assertEq(homeGateway.disputeIDtoHash(homeDisputeID), disputeHash, "dispute hash");
        assertEq(address(homeGateway).balance, homeBalance - rulerCost, "arbitration cost paid");
        (uint96 courtID, IArbitrableV2 arbitrated, , bool ruled) = ruler.disputes(homeDisputeID);
        assertEq(courtID, _defaultSelection ? GENERAL_COURT : MIRRORED_COURT, "court");
        assertEq(address(arbitrated), address(homeGateway), "arbitrated");
        assertFalse(ruled, "ruled on creation");
        HomeGateway.ReceivedDispute memory received = homeGateway.getReceivedDispute(disputeHash);
        assertTrue(received.created, "created");
        assertEq(received.oracleIDs, oracleIDs, "received oracles");
        assertEq(received.threshold, threshold, "received threshold");

        // Ruling leg: the ruler rules, the HomeGateway dispatches the ruling over the same oracles.
        uint256 ruling = 2;
        (uint256 rulingMessageId, Message memory rulingMessage) = _ruleOnHome(homeDisputeID, ruling);
        assertEq(rulingMessage.sender, address(homeGateway), "ruling sender");
        assertEq(rulingMessage.receiver, address(foreignGateway), "ruling receiver");
        assertEq(rulingMessage.threshold, threshold, "ruling threshold");
        assertEq(rulingMessage.data, abi.encode(disputeHash, ruling), "ruling data");
        for (uint256 i = 0; i < oracleIDs.length; i++) {
            assertEq(address(rulingMessage.adapters[i]), address(foreignAdapters[i]), "ruling adapter");
            _assertReported(homeReporters[i], homeYaho, rulingMessageId, rulingMessage);
        }

        // Foreign chain: Yaru delivers the ruling, then anyone has the ForeignGateway rule the arbitrable.
        _deliver(foreignYaru, homeYaho, rulingMessageId, rulingMessage);
        assertEq(rulingCount, 0, "not ruled on delivery");
        _executeRuling(foreignDisputeID);
        assertEq(rulingCount, 1, "rulings received");
        assertEq(lastRuledDisputeID, foreignDisputeID, "ruled dispute");
        assertEq(lastRuling, ruling, "ruling");
        (, bool ruledOnForeign, , bool relayed, , , ) = foreignGateway.disputeHashtoDisputeData(disputeHash);
        assertTrue(ruledOnForeign, "ruled on the foreign chain");
        assertTrue(relayed, "relayed");
    }
}
