// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IERC20L {
    function transferFrom(address, address, uint256) external returns (bool);
}

interface IPoolL {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function mint(address, int24, int24, uint128, bytes calldata) external returns (uint256, uint256);
}

/// @notice Test-only: adds liquidity to a Uniswap v3 pool (the pool calls back for the tokens).
contract TestLP {
    address private active;

    function mint(address pool, int24 lower, int24 upper, uint128 liquidity) external {
        active = pool;
        IPoolL(pool).mint(msg.sender, lower, upper, liquidity, abi.encode(msg.sender));
        active = address(0);
    }

    function uniswapV3MintCallback(uint256 a0, uint256 a1, bytes calldata data) external {
        require(msg.sender == active, "pool");
        address payer = abi.decode(data, (address));
        if (a0 > 0) IERC20L(IPoolL(msg.sender).token0()).transferFrom(payer, msg.sender, a0);
        if (a1 > 0) IERC20L(IPoolL(msg.sender).token1()).transferFrom(payer, msg.sender, a1);
    }
}
