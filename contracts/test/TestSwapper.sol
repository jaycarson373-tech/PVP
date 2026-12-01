// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IERC20T {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

interface IPoolT {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(address, bool, int256, uint160, bytes calldata) external returns (int256, int256);
}

/// @notice Test-only: swaps directly against a Uniswap v3 / Ramses V3 pool to move its price.
///         Not part of the protocol and never deployed outside tests and local demos.
contract TestSwapper {
    uint160 private constant MIN_SQRT = 4295128740;
    uint160 private constant MAX_SQRT = 1461446703485210103287273052203988822378723970341;
    address private active;

    /// @param zeroForOne true sells token0 for token1.
    function swap(address pool, bool zeroForOne, uint256 amountIn) external returns (uint256 out) {
        active = pool;
        (int256 a0, int256 a1) = IPoolT(pool).swap(msg.sender, zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT : MAX_SQRT, abi.encode(msg.sender));
        active = address(0);
        out = uint256(-(zeroForOne ? a1 : a0));
    }

    function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata data) external {
        require(msg.sender == active, "pool");
        address payer = abi.decode(data, (address));
        if (a0 > 0) IERC20T(IPoolT(msg.sender).token0()).transferFrom(payer, msg.sender, uint256(a0));
        if (a1 > 0) IERC20T(IPoolT(msg.sender).token1()).transferFrom(payer, msg.sender, uint256(a1));
    }
}
