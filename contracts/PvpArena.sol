// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

interface IV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function tickSpacing() external view returns (int24);
    function observe(uint32[] calldata) external view returns (int56[] memory, uint160[] memory);
    function increaseObservationCardinalityNext(uint16) external;
}

interface IUniV3Factory {
    function getPool(address, address, uint24) external view returns (address);
}

interface IRamsesV3Factory {
    function getPool(address, address, int24) external view returns (address);
}

/// @title PVP: sealed rounds and open duels on Elysium prices. Players against players, never a house.
/// @notice Arena: each market runs back-to-back rounds. While a round is open, players stake HYPE on up
///         or down, but only a hash of their side goes on chain, so nobody (no bot, no whale, no other
///         player) can see which way the pot leans. Entries close at `lock`; the round then runs for one
///         period; afterwards players reveal, and the revealed winners split everything the losers staked,
///         pro rata. Duels: one player names a side and a stake; whoever takes the other side matches it;
///         the winner takes both stakes.
///
/// @dev    Prices. Both prices of a round are time-weighted average ticks measured *after* entries close:
///         the start price over [lock, lock + window] and the end price over [end - window, end]. Nobody who
///         could still enter knows either one. `window` is half the period for 5 and 15 minute markets and a
///         quarter for 1 and 4 hour markets, so no measuring window is shorter than 150 s.
///
///         Readability guarantee (the void-griefing fix). A Uniswap v3 style oracle stores at most one
///         observation per block *timestamp*, and timestamps are whole seconds: Elysium's ~0.1 s blocks share
///         a timestamp ~10 at a time, so even an attacker swapping in every block adds at most one
///         observation per second. A buffer of N observations therefore always still covers any instant up
///         to N - 1 seconds old. Every market needs `cardinalityNeeded(period) = period + PRICE_GRACE + 60`
///         observations, and no stake is accepted (`ready`) until the pool's *current* cardinality reaches it
///         (cardinality never shrinks). So from a round's `lock` until `end + PRICE_GRACE` both of its prices
///         are readable no matter how hard anyone churns the pool, and anyone may record them in that span
///         (entries, reveals, claims and duel settlement do it automatically; `price` is public). A round is
///         only voided if a price was still unrecorded *after* `end + PRICE_GRACE` and has by then rolled out
///         of the buffer. Duels use the same rule: a settle that cannot read the price inside the grace
///         period reverts (try again) instead of refunding.
///
///         Depth. Opening a market requires a minimum time-weighted (harmonic mean) in-range liquidity over
///         the last hour, expressed in HYPE: 20,000 HYPE for 5 minute markets, 5,000 for 15 minute, 1,000 for
///         1 hour and 250 for 4 hours. The harmonic mean comes from the oracle itself, so it cannot be faked
///         with liquidity added for one block.
///
///         Fee. 2% of winnings accrues in the arena and `flushFees` (anyone) sends it to the burn engine,
///         which can only buy $PVP and destroy it. A broken engine can never block a claim.
///         No owner, no admin, no upgrade.
contract PvpArena {
    uint16 public constant FEE_BPS = 200;            // 2% of winnings only; a refund pays nothing
    uint256 public constant MIN_STAKE = 0.01 ether;
    uint32 public constant REVEAL = 6 hours;         // after a round ends, players have this long to reveal
    uint32 public constant PRICE_GRACE = 1 hours;    // prices can be recorded until end + PRICE_GRACE, guaranteed
    uint32 public constant DEPTH_LOOKBACK = 1 hours; // depth is the harmonic mean liquidity over this span
    uint16 public constant GROW_CHUNK = 600;         // oracle slots per openMarket / warm call: ~13.5M gas, under the 2^24 tx gas cap
    uint8 public constant UP = 1;
    uint8 public constant DOWN = 2;

    address public immutable whype;
    address public immutable uniFactory;
    address public immutable ramsesFactory;
    address public immutable burnEngine;

    struct Market {
        address pool;
        bool hypeIs0;       // WHYPE is the pool's token0
        bool hypeMeasured;  // true: the market asks about HYPE priced in the token (e.g. HYPE/USDC); false: the token priced in HYPE
        uint32 period;      // round length and duel length, seconds
        uint32 window;      // TWAP length, seconds
        uint64 epoch0;      // start of round 0
    }

    struct Round {
        uint128 total;      // everything staked
        uint128 up;         // revealed up stake
        uint128 down;       // revealed down stake
        int24 tickLock;     // start price (TWAP over [lock, lock + window])
        int24 tickEnd;      // end price (TWAP over [end - window, end])
        uint8 flags;        // 1 start priced, 2 end priced, 4 void
    }

    struct Entry {
        uint128 stake;
        bytes32 commit;
        uint8 side;         // 0 sealed, UP, DOWN
        bool claimed;
    }

    struct Duel {
        address maker;
        address taker;
        uint32 market;
        bool makerUp;
        uint8 state;        // 0 open, 1 live, 2 settled, 3 cancelled
        uint128 stake;
        uint64 deadline;    // last moment it can be taken
        uint64 start;       // when it was taken
        int24 tick0;        // TWAP over [start, start + window], recorded at settlement
        int24 tick1;        // TWAP over [end - window, end], recorded at settlement
    }

    Market[] public markets;
    mapping(bytes32 => uint256) public marketIdPlusOne;
    mapping(uint256 => mapping(uint256 => Round)) public rounds;
    mapping(uint256 => mapping(uint256 => mapping(address => Entry))) public entries;
    Duel[] public duels;
    uint256 public feesPending;  // fees waiting for flushFees
    uint256 public feesFlushed;  // fees already sent to the burn engine
    uint256 private locked = 1;

    event MarketOpened(uint256 indexed market, address indexed pool, uint32 period, bool hypeMeasured, uint256 depth);
    event OracleGrown(address indexed pool, uint16 cardinalityNext);
    event Entered(uint256 indexed market, uint256 indexed round, address indexed player, uint256 stake);
    event Revealed(uint256 indexed market, uint256 indexed round, address indexed player, uint8 side, uint256 stake);
    event Priced(uint256 indexed market, uint256 indexed round, bool lock, int24 tick);
    event Voided(uint256 indexed market, uint256 indexed round);
    event Claimed(uint256 indexed market, uint256 indexed round, address indexed player, uint256 stake, uint256 paid, uint256 fee);
    event DuelMade(uint256 indexed id, address indexed maker, uint256 indexed market, bool makerUp, uint256 stake, uint64 deadline);
    event DuelTaken(uint256 indexed id, address indexed taker, uint64 start);
    event DuelSettled(uint256 indexed id, address winner, uint256 paid, uint256 fee);
    event DuelCancelled(uint256 indexed id);
    event FeesFlushed(address indexed to, uint256 amount);

    error NotAPool();
    error NotHypePair();
    error BadPeriod();
    error ThinOracle();
    error ShallowPool(uint256 depth, uint256 needed);
    error OracleWarming(uint16 cardinality, uint16 needed);
    error Exists();
    error NoMarket();
    error SmallStake();
    error WrongCommit();
    error NotRevealTime();
    error BadReveal();
    error NotClaimable();
    error DuelState();
    error WrongStake();
    error TooEarly();
    error PriceUnavailable();
    error Reentrancy();
    error SendFailed();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address whype_, address uniFactory_, address ramsesFactory_, address burnEngine_) {
        whype = whype_;
        uniFactory = uniFactory_;
        ramsesFactory = ramsesFactory_;
        burnEngine = burnEngine_;
    }

    // ================================================================ parameters

    /// @notice TWAP length for a period: half of it for 5 and 15 minute markets, a quarter for 1 and 4 hours.
    function windowOf(uint32 period) public pure returns (uint32) {
        return period <= 900 ? period / 2 : period / 4;
    }

    /// @notice Oracle observations a pool must hold before a market on it takes stakes (see the contract notes).
    function cardinalityNeeded(uint32 period) public pure returns (uint16) {
        return uint16(period + PRICE_GRACE + 60);
    }

    /// @notice Minimum time-weighted in-range HYPE depth (wei) a pool needs for a market of this period.
    function minDepth(uint32 period) public pure returns (uint256) {
        if (period == 300) return 20_000 ether;
        if (period == 900) return 5_000 ether;
        if (period == 3600) return 1_000 ether;
        return 250 ether;
    }

    // ================================================================ markets

    /// @notice Anyone can open a market on a real WHYPE pool from either factory, with a 5 minute, 15 minute,
    ///         1 hour or 4 hour period. The pool must remember the last hour of prices and be deep enough for
    ///         the period. Opening also grows the pool's oracle buffer (by up to GROW_CHUNK slots per call);
    ///         the market takes stakes once the buffer holds `cardinalityNeeded(period)` observations.
    function openMarket(address pool, uint32 period, bool hypeMeasured) external returns (uint256 id) {
        if (period != 300 && period != 900 && period != 3600 && period != 14400) revert BadPeriod();
        bytes32 k = keccak256(abi.encode(pool, period, hypeMeasured));
        if (marketIdPlusOne[k] != 0) revert Exists();
        bool hypeIs0 = _verify(pool);
        (uint256 depth, bool ok) = depthOf(pool, hypeIs0);
        if (!ok) revert ThinOracle();
        if (depth < minDepth(period)) revert ShallowPool(depth, minDepth(period));
        _grow(pool, cardinalityNeeded(period));
        id = markets.length;
        markets.push(Market(pool, hypeIs0, hypeMeasured, period, windowOf(period), uint64(block.timestamp - (block.timestamp % period))));
        marketIdPlusOne[k] = id + 1;
        emit MarketOpened(id, pool, period, hypeMeasured, depth);
    }

    /// @notice Grow a market's pool oracle by another chunk. Anyone can call (and pay the gas).
    function warm(uint256 m) external {
        Market memory mk = _market(m);
        _grow(mk.pool, cardinalityNeeded(mk.period));
    }

    /// @notice Whether a market takes stakes: its pool's oracle holds enough observations, and how many.
    function ready(uint256 m) public view returns (bool, uint16 cardinality, uint16 cardinalityNext, uint16 needed) {
        Market memory mk = _market(m);
        (cardinality, cardinalityNext) = _cardinality(mk.pool);
        needed = cardinalityNeeded(mk.period);
        return (cardinality >= needed, cardinality, cardinalityNext, needed);
    }

    /// @notice Harmonic-mean in-range liquidity over the last DEPTH_LOOKBACK, as virtual HYPE reserves (wei).
    function depthOf(address pool, bool hypeIs0) public view returns (uint256 depth, bool ok) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = DEPTH_LOOKBACK;
        try IV3Pool(pool).observe(ago) returns (int56[] memory cum, uint160[] memory spl) {
            int56 d = cum[1] - cum[0];
            int56 w = int56(uint56(DEPTH_LOOKBACK));
            int56 t = d / w;
            if (d < 0 && d % w != 0) t--;
            uint256 dl;
            unchecked { dl = uint256(spl[1] - spl[0]); }
            if (dl == 0) return (0, false);
            uint256 liq = (uint256(DEPTH_LOOKBACK) << 128) / dl;
            uint256 sqrtP = TickMath.getSqrtPriceAtTick(int24(t));
            depth = hypeIs0 ? FullMath.mulDiv(liq, 1 << 96, sqrtP) : FullMath.mulDiv(liq, sqrtP, 1 << 96);
            ok = true;
        } catch {
            return (0, false);
        }
    }

    // ================================================================ the arena

    /// @notice The round taking entries right now.
    function currentRound(uint256 m) public view returns (uint256) {
        Market memory mk = _market(m);
        return (block.timestamp - mk.epoch0) / mk.period;
    }

    /// @notice The hash a player commits: their side, a secret salt, themselves, the market and the round.
    function commitmentOf(uint8 side, bytes32 salt, address player, uint256 m, uint256 r) public pure returns (bytes32) {
        return keccak256(abi.encode(side, salt, player, m, r));
    }

    /// @notice Stake HYPE in the open round with a sealed side. Adding more later needs the same commitment.
    function enter(uint256 m, bytes32 commitment) external payable nonReentrant {
        if (msg.value < MIN_STAKE) revert SmallStake();
        _requireReady(m);
        uint256 r = currentRound(m);
        Entry storage e = entries[m][r][msg.sender];
        if (e.stake == 0) e.commit = commitment;
        else if (e.commit != commitment) revert WrongCommit();
        e.stake += uint128(msg.value);
        rounds[m][r].total += uint128(msg.value);
        if (r > 0) _price(m, r - 1); // the previous round is running: record its start price once measured
        if (r > 1) _price(m, r - 2); // and the one before has ended
        emit Entered(m, r, msg.sender, msg.value);
    }

    /// @notice After a round ends, open your side. Unrevealed stakes count as losing.
    function reveal(uint256 m, uint256 r, uint8 side, bytes32 salt) external {
        (, , uint64 end, uint64 revealEnd) = times(m, r);
        if (block.timestamp < end || block.timestamp >= revealEnd) revert NotRevealTime();
        Entry storage e = entries[m][r][msg.sender];
        if (e.stake == 0 || e.side != 0 || (side != UP && side != DOWN) || commitmentOf(side, salt, msg.sender, m, r) != e.commit) revert BadReveal();
        e.side = side;
        Round storage rd = rounds[m][r];
        if (side == UP) rd.up += e.stake;
        else rd.down += e.stake;
        _price(m, r);
        emit Revealed(m, r, msg.sender, side, e.stake);
    }

    /// @notice Record a round's prices. Anyone can call; entries, reveals and claims call it too. Both prices
    ///         are guaranteed readable until `end + PRICE_GRACE`.
    function price(uint256 m, uint256 r) external {
        _market(m);
        _price(m, r);
    }

    /// @notice After the reveal window: winners take their stake plus their share of the losing stakes;
    ///         in a void round (flat price, unreadable price, or no revealed winner) everyone is refunded.
    function claim(uint256 m, uint256 r) external nonReentrant returns (uint256 paid) {
        (, , , uint64 revealEnd) = times(m, r);
        if (block.timestamp < revealEnd) revert NotClaimable();
        _price(m, r);
        Entry storage e = entries[m][r][msg.sender];
        if (e.stake == 0 || e.claimed) revert NotClaimable();
        (uint8 winner, uint128 winPool, uint128 losePool) = outcome(m, r);
        uint256 fee;
        if (winner == 0) {
            paid = e.stake;
        } else {
            if (e.side != winner) revert NotClaimable();
            uint256 gain = (uint256(losePool) * e.stake) / winPool;
            fee = (gain * FEE_BPS) / 10_000;
            paid = e.stake + gain - fee;
        }
        e.claimed = true;
        feesPending += fee;
        _send(msg.sender, paid);
        emit Claimed(m, r, msg.sender, e.stake, paid, fee);
    }

    /// @notice The winning side (0 = void or not yet priced: everyone refunded), the revealed winning stake
    ///         and the rest. Only final once the reveal window has closed.
    function outcome(uint256 m, uint256 r) public view returns (uint8 winner, uint128 winPool, uint128 losePool) {
        Round memory rd = rounds[m][r];
        if (rd.flags & 4 != 0 || rd.flags & 3 != 3 || rd.tickEnd == rd.tickLock) return (0, 0, 0);
        winner = _isUp(markets[m], rd.tickLock, rd.tickEnd) ? UP : DOWN;
        winPool = winner == UP ? rd.up : rd.down;
        if (winPool == 0) return (0, 0, 0);
        losePool = rd.total - winPool;
    }

    /// @notice A round's timeline: entries until `lock`, the price runs from `lock` to `end`, reveals until `revealEnd`.
    function times(uint256 m, uint256 r) public view returns (uint64 start, uint64 lock, uint64 end, uint64 revealEnd) {
        Market memory mk = _market(m);
        start = mk.epoch0 + uint64(r) * mk.period;
        lock = start + mk.period;
        end = lock + mk.period;
        revealEnd = end + REVEAL;
    }

    function _price(uint256 m, uint256 r) private {
        Round storage rd = rounds[m][r];
        if (rd.flags & 4 != 0 || rd.total == 0) return;
        Market memory mk = markets[m];
        (, uint64 lock, uint64 end,) = times(m, r);
        bool late = block.timestamp > end + PRICE_GRACE; // only now may an unreadable price void the round
        if (rd.flags & 1 == 0 && block.timestamp >= lock + mk.window) {
            (int24 t, bool ok) = _twap(mk.pool, lock, lock + mk.window);
            if (ok) {
                rd.tickLock = t;
                rd.flags |= 1;
                emit Priced(m, r, true, t);
            } else if (late) {
                rd.flags |= 4;
                emit Voided(m, r);
                return;
            }
        }
        if (rd.flags & 2 == 0 && block.timestamp >= end) {
            (int24 t, bool ok) = _twap(mk.pool, end - mk.window, end);
            if (ok) {
                rd.tickEnd = t;
                rd.flags |= 2;
                emit Priced(m, r, false, t);
            } else if (late) {
                rd.flags |= 4;
                emit Voided(m, r);
            }
        }
    }

    // ================================================================ duels

    /// @notice Offer a duel: your side and stake, open to anyone until `deadline`. Its length is the market's period.
    function makeDuel(uint256 m, bool up, uint64 deadline) external payable returns (uint256 id) {
        _requireReady(m);
        if (msg.value < MIN_STAKE) revert SmallStake();
        if (deadline <= block.timestamp) revert TooEarly();
        id = duels.length;
        duels.push(Duel(msg.sender, address(0), uint32(m), up, 0, uint128(msg.value), deadline, 0, 0, 0));
        emit DuelMade(id, msg.sender, m, up, msg.value, deadline);
    }

    /// @notice Take the other side of an open duel with an equal stake. The duel runs one period from now;
    ///         its start price is measured over the first `window` seconds, so the taker can't see it either.
    function takeDuel(uint256 id) external payable {
        if (id >= duels.length) revert DuelState();
        Duel storage d = duels[id];
        if (d.state != 0 || block.timestamp > d.deadline || msg.sender == d.maker) revert DuelState();
        if (msg.value != d.stake) revert WrongStake();
        _requireReady(d.market);
        d.taker = msg.sender;
        d.state = 1;
        d.start = uint64(block.timestamp);
        emit DuelTaken(id, msg.sender, d.start);
    }

    /// @notice After the duel's period, anyone settles it: the winner gets both stakes less 2% of the win.
    ///         A flat price refunds both. If the price can't be read during the grace period the call
    ///         reverts (it can't happen on a ready market); only after the grace period does it refund.
    function settleDuel(uint256 id) external nonReentrant {
        if (id >= duels.length) revert DuelState();
        Duel storage d = duels[id];
        if (d.state != 1) revert DuelState();
        Market memory mk = markets[d.market];
        uint64 end = d.start + mk.period;
        if (block.timestamp < end) revert TooEarly();
        (int24 t0, bool ok0) = _twap(mk.pool, d.start, d.start + mk.window);
        (int24 t1, bool ok1) = _twap(mk.pool, end - mk.window, end);
        if (!(ok0 && ok1) && block.timestamp <= end + PRICE_GRACE) revert PriceUnavailable();
        d.state = 2;
        if (!(ok0 && ok1) || t0 == t1) {
            _send(d.maker, d.stake);
            _send(d.taker, d.stake);
            emit DuelSettled(id, address(0), 0, 0);
            return;
        }
        d.tick0 = t0;
        d.tick1 = t1;
        address winner = _isUp(mk, t0, t1) == d.makerUp ? d.maker : d.taker;
        uint256 fee = (uint256(d.stake) * FEE_BPS) / 10_000;
        uint256 paid = 2 * uint256(d.stake) - fee;
        feesPending += fee;
        _send(winner, paid);
        emit DuelSettled(id, winner, paid, fee);
    }

    /// @notice The maker withdraws an untaken duel (or anyone, for the maker, after its deadline).
    function cancelDuel(uint256 id) external nonReentrant {
        if (id >= duels.length) revert DuelState();
        Duel storage d = duels[id];
        if (d.state != 0 || (msg.sender != d.maker && block.timestamp <= d.deadline)) revert DuelState();
        d.state = 3;
        _send(d.maker, d.stake);
        emit DuelCancelled(id);
    }

    // ================================================================ fees

    /// @notice Send accrued fees to the burn engine. Anyone can call.
    function flushFees() external nonReentrant returns (uint256 amount) {
        amount = feesPending;
        if (amount == 0) return 0;
        feesPending = 0;
        feesFlushed += amount;
        _send(burnEngine, amount);
        emit FeesFlushed(burnEngine, amount);
    }

    function marketCount() external view returns (uint256) { return markets.length; }
    function duelCount() external view returns (uint256) { return duels.length; }

    // ================================================================ internals

    function _market(uint256 m) private view returns (Market memory mk) {
        if (m >= markets.length) revert NoMarket();
        mk = markets[m];
    }

    function _requireReady(uint256 m) private view {
        Market memory mk = _market(m);
        (uint16 c,) = _cardinality(mk.pool);
        uint16 need = cardinalityNeeded(mk.period);
        if (c < need) revert OracleWarming(c, need);
    }

    /// @dev Reads (observationCardinality, observationCardinalityNext) from slot0. Only the first five words
    ///      are decoded, so forks whose later slot0 fields differ (Ramses V3) read the same way.
    function _cardinality(address pool) private view returns (uint16 c, uint16 next) {
        (bool ok, bytes memory data) = pool.staticcall(abi.encodeWithSignature("slot0()"));
        if (!ok || data.length < 160) return (0, 0);
        (, , , c, next) = abi.decode(data, (uint160, int24, uint16, uint16, uint16));
    }

    function _grow(address pool, uint16 need) private {
        (, uint16 next) = _cardinality(pool);
        if (next >= need) return;
        uint256 target = uint256(next) + GROW_CHUNK;
        if (target > need) target = need;
        IV3Pool(pool).increaseObservationCardinalityNext(uint16(target));
        emit OracleGrown(pool, uint16(target));
    }

    /// @dev Did the market's price go up between two ticks? A tick is log1.0001(token1 per token0).
    function _isUp(Market memory mk, int24 a, int24 b) private pure returns (bool) {
        bool coinUp = mk.hypeIs0 ? b < a : b > a; // WHYPE as token0: a higher tick means more coin per HYPE, a cheaper coin
        return mk.hypeMeasured ? !coinUp : coinUp;
    }

    /// @dev Arithmetic-mean tick over [from, to] (timestamps), or ok = false if the pool can't answer.
    function _twap(address pool, uint64 from, uint64 to) private view returns (int24, bool) {
        if (to <= from || to > block.timestamp) return (0, false);
        uint32[] memory ago = new uint32[](2);
        ago[0] = uint32(block.timestamp - from);
        ago[1] = uint32(block.timestamp - to);
        try IV3Pool(pool).observe(ago) returns (int56[] memory cum, uint160[] memory) {
            int56 d = cum[1] - cum[0];
            int56 w = int56(uint56(to - from));
            int56 t = d / w;
            if (d < 0 && d % w != 0) t--;
            return (int24(t), true);
        } catch {
            return (0, false);
        }
    }

    function _verify(address pool) private view returns (bool hypeIs0) {
        if (pool.code.length == 0) revert NotAPool();
        address t0 = IV3Pool(pool).token0();
        address t1 = IV3Pool(pool).token1();
        if (t0 == whype) hypeIs0 = true;
        else if (t1 != whype) revert NotHypePair();
        bool ok;
        try IV3Pool(pool).fee() returns (uint24 f) {
            try IUniV3Factory(uniFactory).getPool(t0, t1, f) returns (address p) { ok = p == pool; } catch {}
        } catch {}
        if (!ok) {
            try IV3Pool(pool).tickSpacing() returns (int24 s) {
                try IRamsesV3Factory(ramsesFactory).getPool(t0, t1, s) returns (address p) { ok = p == pool; } catch {}
            } catch {}
        }
        if (!ok) revert NotAPool();
    }

    function _send(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert SendFailed();
    }
}
