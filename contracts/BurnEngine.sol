// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

interface IMontraHook {
    function poolKey(bytes32 poolId) external view returns (address, address, uint24, int24, address);
    function claim(bytes32 poolId, address to) external returns (uint256);
}

interface IMontraToken {
    function poolId() external view returns (bytes32);
    function hook() external view returns (address);
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/// @title BurnEngine: every HYPE it receives buys $PVP and destroys it
/// @notice The PVP arena's 2% fee (and the token's own Montra creator fees, once the engine is the fee
///         recipient) land here. The engine can do exactly one thing with them: swap HYPE for the token in
///         its Montra Uniswap v4 pool and send what it bought to the dead address. There is no withdraw, no
///         sweep and no upgrade. The owner can only name the operator.
///
///         Sandwich protection: the operator burns with an explicit `minOut`, at most `maxPerRun` HYPE, at
///         most once per `cooldown`. If the operator goes quiet for `staleAfter`, anyone can run a small burn
///         (`maxPerRun / 10`) with their own `minOut`, so the engine never gets stuck.
/// @dev Ported from the Slipstream BurnEngine (same design), built against @uniswap/v4-core 1.0.2 types.
contract BurnEngine is IUnlockCallback {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    IPoolManager public immutable manager;
    IMontraToken public immutable token;
    bytes32 public immutable poolId;
    uint256 public immutable maxPerRun;
    uint256 public immutable cooldown;
    uint256 public immutable staleAfter;

    address public owner;
    address public operator;
    uint256 public lastRun;
    uint256 public totalHypeSpent;
    uint256 public totalBurned;
    uint256 public runs;

    event Received(address indexed from, uint256 amount);
    event Burned(address indexed caller, uint256 hypeIn, uint256 tokensBurned);
    event OperatorSet(address indexed operator);
    event OwnerSet(address indexed owner);
    event FeesClaimed(uint256 amount);

    error NotOwner();
    error NotAllowed();
    error TooSoon();
    error Nothing();
    error Slippage(uint256 out, uint256 minOut);
    error NotManager();
    error BadConfig();

    /// @param montraHook_ the Montra hook the token must report, so the engine can only be built on a Montra coin.
    constructor(
        address manager_,
        address token_,
        address montraHook_,
        address owner_,
        address operator_,
        uint256 maxPerRun_,
        uint256 cooldown_,
        uint256 staleAfter_
    ) {
        if (manager_ == address(0) || token_ == address(0) || owner_ == address(0)) revert BadConfig();
        if (maxPerRun_ == 0 || cooldown_ < 5 minutes || staleAfter_ < cooldown_) revert BadConfig();
        if (IMontraToken(token_).hook() != montraHook_) revert BadConfig();
        manager = IPoolManager(manager_);
        token = IMontraToken(token_);
        poolId = IMontraToken(token_).poolId();
        maxPerRun = maxPerRun_;
        cooldown = cooldown_;
        staleAfter = staleAfter_;
        owner = owner_;
        operator = operator_;
        lastRun = block.timestamp; // the operator's grace period starts at deploy
        emit OwnerSet(owner_);
        emit OperatorSet(operator_);
        // the pool must be HYPE-paired, or every burn would fail
        PoolKey memory key = poolKey();
        if (Currency.unwrap(key.currency0) != address(0)) revert BadConfig();
        if (Currency.unwrap(key.currency1) != token_) revert BadConfig();
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    // ------------------------------------------------------------------ views

    function poolKey() public view returns (PoolKey memory key) {
        (address c0, address c1, uint24 fee, int24 spacing, address hooks) = IMontraHook(token.hook()).poolKey(poolId);
        key = PoolKey(Currency.wrap(c0), Currency.wrap(c1), fee, spacing, IHooks(hooks));
    }

    /// @notice HYPE the next run may spend, and whether `who` may run it now.
    function nextRun(address who) public view returns (uint256 amount, bool allowed) {
        bool isOperator = who == operator;
        bool stale = block.timestamp >= lastRun + staleAfter;
        allowed = (isOperator && block.timestamp >= lastRun + cooldown) || (!isOperator && stale);
        uint256 cap = isOperator ? maxPerRun : maxPerRun / 10;
        amount = address(this).balance < cap ? address(this).balance : cap;
    }

    // ------------------------------------------------------------------ actions

    /// @notice Pull the token's Montra creator fees into the engine (works once the engine is the pool's fee
    ///         recipient). Anyone can call.
    function claimFees() external returns (uint256 amount) {
        amount = IMontraHook(token.hook()).claim(poolId, address(this));
        emit FeesClaimed(amount);
    }

    /// @notice Buy the token with HYPE and burn it.
    function burn(uint256 minOut) external returns (uint256 burned) {
        (uint256 amount, bool allowed) = nextRun(msg.sender);
        if (!allowed) {
            if (msg.sender == operator) revert TooSoon();
            revert NotAllowed();
        }
        if (amount == 0) revert Nothing();
        lastRun = block.timestamp;

        uint256 before = token.balanceOf(address(this));
        manager.unlock(abi.encode(amount));
        burned = token.balanceOf(address(this)) - before;
        if (burned < minOut || burned == 0) revert Slippage(burned, minOut);

        // also sweep any token dust that arrived some other way
        uint256 all = token.balanceOf(address(this));
        require(token.transfer(DEAD, all), "transfer");

        totalHypeSpent += amount;
        totalBurned += all;
        runs += 1;
        emit Burned(msg.sender, amount, all);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert NotManager();
        uint256 amount = abi.decode(data, (uint256));
        PoolKey memory key = poolKey();
        // HYPE (native, address 0) is always currency0 of a Montra pool: sell it for the token
        BalanceDelta delta = manager.swap(
            key,
            SwapParams({zeroForOne: true, amountSpecified: -int256(amount), sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            ""
        );
        // pay the HYPE owed (negative delta), take the token bought (positive delta)
        manager.settle{value: uint256(uint128(-delta.amount0()))}();
        manager.take(key.currency1, address(this), uint256(uint128(delta.amount1())));
        return "";
    }

    // ------------------------------------------------------------------ admin (operator only)

    function setOperator(address op) external {
        if (msg.sender != owner) revert NotOwner();
        operator = op;
        emit OperatorSet(op);
    }

    function transferOwnership(address to) external {
        if (msg.sender != owner) revert NotOwner();
        if (to == address(0)) revert BadConfig();
        owner = to;
        emit OwnerSet(to);
    }
}
