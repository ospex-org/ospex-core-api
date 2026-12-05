import { Interface } from 'ethers';

/** The games set's reads, copied by signature from the contracts' interface. */
export const GAMES_ABI = new Interface([
  'function getOpenGames(uint256 offset, uint256 count) view returns ((uint256 gameId, uint8 status, uint64 start, uint64 window, uint64 day7Clock, uint64 disputedAt, string league, uint64 date)[] rows, uint256 total)',
  'function getGameIdentity(uint256 gameId) view returns (string league, string homeTeam, string awayTeam, uint64 date, (uint8 seat, string id)[] hints)',
  'function getGameStatus(uint256 gameId) view returns (uint8)',
  'function getGameStart(uint256 gameId) view returns (uint64)',
  'function getGameTerms(uint256 gameId) view returns ((uint64 window, uint64 day7Clock, uint64 day30Clock, uint96 fee))',
  'function getGameScores(uint256 gameId) view returns (uint32 homeScore, uint32 awayScore)',
]);

/** The matching contract's reads. */
export const MATCHING_ABI = new Interface([
  'function getOrderHash((address account, uint256 gameId, address scorer, int32 lineTicks, uint8 positionType, uint16 oddsTick, uint256 riskAmount, uint256 nonce, uint256 expiry, uint256 minFill) order) view returns (bytes32)',
  'function s_filledRisk(bytes32 orderHash) view returns (uint256)',
  'function s_takingStakeCapLifted() view returns (bool)',
  'function ORDER_TYPEHASH() view returns (bytes32)',
]);

/** The markets module's reads. */
export const MARKETS_ABI = new Interface([
  'function getMarketId(uint256 gameId, address scorer, int32 lineTicks) view returns (uint256)',
  'function getMarket(uint256 marketId) view returns ((uint256 gameId, address scorer, int32 lineTicks, uint8 status, uint8 outcome))',
]);

/** The positions module's read. */
export const POSITIONS_ABI = new Interface([
  'function getPosition(uint256 marketId, address user, uint8 side) view returns ((uint256 risk, uint256 profit, uint8 side, bool claimed))',
]);

/** The signpost's entry read. */
export const SIGNPOST_ABI = new Interface([
  'function getEntry(uint256 id) view returns ((uint8 kind, address coin, address[] contracts, bytes32[] codeHashes, bytes20 commit, uint64 deployBlock, uint8 status, string reason))',
]);
