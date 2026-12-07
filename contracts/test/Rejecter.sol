// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Test-only: a fee sink that refuses HYPE, to show a broken sink can never block a claim.
contract Rejecter {
    receive() external payable {
        revert("no");
    }
}
