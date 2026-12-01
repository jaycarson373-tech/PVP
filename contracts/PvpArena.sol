// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function tickSpacing() external view returns (int24);
    function observe(uint32[] calldata) external view returns (int56[] memory, uint160[] memory);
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
///         player) can see which way the pot leans. The round then runs for one period; afterwards players
///         reveal, and the revealed winners split everything the losers staked, pro rata.
///         Duels: one player names a side and a stake; whoever takes the other side matches it; the winner
///         takes both stakes.
/// @dev Prices are time-weighted average ticks read from a Uniswap v3 or Ramses V3 WHYPE pool over fixed
///      intervals, so a result does not depend on when anyone calls. If an interval can no longer be read
///      (the pool's observation buffer moved past it), the round is void and every stake is refunded.
///      No owner, no admin, no upgrade. The only fee is 2% of winnings, sent to an address fixed at deploy.
contract PvpArena {
    uint16 public constant FEE_BPS = 200;            // 2% of winnings only; a refund pays nothing
    uint256 public constant MIN_STAKE = 0.01 ether;
    uint32 public constant REVEAL = 6 hours;         // after a round ends, players have this long to reveal
    uint8 public constant UP = 1;
    uint8 public constant DOWN = 2;

    address public immutable whype;
    address public immutable uniFactory;
    address public immutable ramsesFactory;
    address public immutable feeSink;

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
        int24 tickLock;
        int24 tickEnd;
        uint8 flags;        // 1 lock priced, 2 end priced, 4 void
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
        uint64 start;
        int24 tick0;
        int24 tick1;
    }

    Market[] public markets;
    mapping(bytes32 => uint256) public marketIdPlusOne;
    mapping(uint256 => mapping(uint256 => Round)) public rounds;
    mapping(uint256 => mapping(uint256 => mapping(address => Entry))) public entries;
    Duel[] public duels;
    uint256 private locked = 1;

    event MarketOpened(uint256 indexed market, address indexed pool, uint32 period, bool hypeMeasured);
    event Entered(uint256 indexed market, uint256 indexed round, address indexed player, uint256 stake);
    event Revealed(uint256 indexed market, uint256 indexed round, address indexed player, uint8 side, uint256 stake);
    event Priced(uint256 indexed market, uint256 indexed round, bool lock, int24 tick);
    event Voided(uint256 indexed market, uint256 indexed round);
    event Claimed(uint256 indexed market, uint256 indexed round, address indexed player, uint256 paid, uint256 fee);
    event DuelMade(uint256 indexed id, address indexed maker, uint256 indexed market, bool makerUp, uint256 stake, uint64 deadline);
    event DuelTaken(uint256 indexed id, address indexed taker, int24 tick0);
    event DuelSettled(uint256 indexed id, address winner, uint256 paid, uint256 fee);
    event DuelCancelled(uint256 indexed id);

    error NotAPool();
    error NotHypePair();
    error BadPeriod();
    error ThinOracle();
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
    error Reentrancy();
    error SendFailed();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address whype_, address uniFactory_, address ramsesFactory_, address feeSink_) {
        whype = whype_;
        uniFactory = uniFactory_;
        ramsesFactory = ramsesFactory_;
        feeSink = feeSink_;
    }

    // ================================================================ markets

    /// @notice Anyone can open a market on a real WHYPE pool from either factory, with a 5 minute,
    ///         15 minute, 1 hour or 4 hour period. The pool must already remember two periods of prices.
    function openMarket(address pool, uint32 period, bool hypeMeasured) external returns (uint256 id) {
        if (period != 300 && period != 900 && period != 3600 && period != 14400) revert BadPeriod();
        bytes32 k = keccak256(abi.encode(pool, period, hypeMeasured));
        if (marketIdPlusOne[k] != 0) revert Exists();
        bool hypeIs0 = _verify(pool);
        (, bool ok) = _twap(pool, uint64(block.timestamp) - 2 * period, uint64(block.timestamp) - 2 * period + period / 4);
        if (!ok) revert ThinOracle();
        id = markets.length;
        markets.push(Market(pool, hypeIs0, hypeMeasured, period, period / 4, uint64(block.timestamp - (block.timestamp % period))));
        marketIdPlusOne[k] = id + 1;
        emit MarketOpened(id, pool, period, hypeMeasured);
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
        uint256 r = currentRound(m);
        Entry storage e = entries[m][r][msg.sender];
        if (e.stake == 0) e.commit = commitment;
        else if (e.commit != commitment) revert WrongCommit();
        e.stake += uint128(msg.value);
        rounds[m][r].total += uint128(msg.value);
        if (r > 0) _price(m, r - 1); // the previous round has just locked: record its opening price now
        if (r > 1) _price(m, r - 2); // and the one before has just ended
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

    /// @notice Record a round's prices while the pool still remembers them. Anyone can call; entries and
    ///         reveals call it too.
    function price(uint256 m, uint256 r) external {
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
        _send(msg.sender, paid);
        _send(feeSink, fee);
        emit Claimed(m, r, msg.sender, paid, fee);
    }

    /// @notice The winning side (0 = void, everyone refunded), the revealed winning stake and the rest.
    ///         Only final once the reveal window has closed.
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
        if (rd.flags & 4 != 0) return;
        Market memory mk = markets[m];
        (, uint64 lock, uint64 end,) = times(m, r);
        if (rd.flags & 1 == 0 && block.timestamp >= lock) {
            (int24 t, bool ok) = _twap(mk.pool, lock - mk.window, lock);
            if (!ok) { rd.flags |= 4; emit Voided(m, r); return; }
            rd.tickLock = t;
            rd.flags |= 1;
            emit Priced(m, r, true, t);
        }
        if (rd.flags & 2 == 0 && block.timestamp >= end) {
            (int24 t, bool ok) = _twap(mk.pool, end - mk.window, end);
            if (!ok) { rd.flags |= 4; emit Voided(m, r); return; }
            rd.tickEnd = t;
            rd.flags |= 2;
            emit Priced(m, r, false, t);
        }
    }

    // ================================================================ duels

    /// @notice Offer a duel: your side and stake, open to anyone until `deadline`. Its length is the market's period.
    function makeDuel(uint256 m, bool up, uint64 deadline) external payable returns (uint256 id) {
        _market(m);
        if (msg.value < MIN_STAKE) revert SmallStake();
        if (deadline <= block.timestamp) revert TooEarly();
        id = duels.length;
        duels.push(Duel(msg.sender, address(0), uint32(m), up, 0, uint128(msg.value), deadline, 0, 0, 0));
        emit DuelMade(id, msg.sender, m, up, msg.value, deadline);
    }

    /// @notice Take the other side of an open duel with an equal stake. The opening price is the TWAP up to now.
    function takeDuel(uint256 id) external payable {
        Duel storage d = duels[id];
        if (d.state != 0 || block.timestamp > d.deadline || msg.sender == d.maker) revert DuelState();
        if (msg.value != d.stake) revert WrongStake();
        Market memory mk = markets[d.market];
        (int24 t, bool ok) = _twap(mk.pool, uint64(block.timestamp) - mk.window, uint64(block.timestamp));
        if (!ok) revert ThinOracle();
        d.taker = msg.sender;
        d.state = 1;
        d.start = uint64(block.timestamp);
        d.tick0 = t;
        emit DuelTaken(id, msg.sender, t);
    }

    /// @notice After the duel's period, anyone settles it: the winner gets both stakes less 2% of the win.
    ///         A flat or unreadable price refunds both.
    function settleDuel(uint256 id) external nonReentrant {
        Duel storage d = duels[id];
        if (d.state != 1) revert DuelState();
        Market memory mk = markets[d.market];
        uint64 end = d.start + mk.period;
        if (block.timestamp < end) revert TooEarly();
        d.state = 2;
        (int24 t, bool ok) = _twap(mk.pool, end - mk.window, end);
        if (!ok || t == d.tick0) {
            _send(d.maker, d.stake);
            _send(d.taker, d.stake);
            emit DuelSettled(id, address(0), 0, 0);
            return;
        }
        d.tick1 = t;
        address winner = _isUp(mk, d.tick0, t) == d.makerUp ? d.maker : d.taker;
        uint256 fee = (uint256(d.stake) * FEE_BPS) / 10_000;
        uint256 paid = 2 * uint256(d.stake) - fee;
        _send(winner, paid);
        _send(feeSink, fee);
        emit DuelSettled(id, winner, paid, fee);
    }

    /// @notice The maker withdraws an untaken duel (or anyone, for the maker, after its deadline).
    function cancelDuel(uint256 id) external nonReentrant {
        Duel storage d = duels[id];
        if (d.state != 0 || (msg.sender != d.maker && block.timestamp <= d.deadline)) revert DuelState();
        d.state = 3;
        _send(d.maker, d.stake);
        emit DuelCancelled(id);
    }

    function marketCount() external view returns (uint256) { return markets.length; }
    function duelCount() external view returns (uint256) { return duels.length; }

    // ================================================================ internals

    function _market(uint256 m) private view returns (Market memory mk) {
        if (m >= markets.length) revert NoMarket();
        mk = markets[m];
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
