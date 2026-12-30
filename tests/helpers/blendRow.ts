/** What a `current_odds` row of a number made from several bookmakers holds beside its line, prices and times. */
export const BLEND_COLUMNS = {
  source: 'ospex_blend',
  away_p_novig: 0.4,
  home_p_novig: 0.6,
  away_p_market: 0.42,
  home_p_market: 0.62,
  sources_at_line: 5,
  sources_counted: 3,
  no_number_reason: null,
};

const COUNTS = { sourcesAtLine: 5, sourcesCounted: 3, noNumberReason: null };

/** The `blend` that {@link BLEND_COLUMNS} is served as on a moneyline or a spread. */
export const TEAM_BLEND = {
  awayFairProbability: 0.4,
  homeFairProbability: 0.6,
  awayMarketProbability: 0.42,
  homeMarketProbability: 0.62,
  ...COUNTS,
};

/** The `blend` that {@link BLEND_COLUMNS} is served as on a total. */
export const TOTAL_BLEND = {
  overFairProbability: 0.4,
  underFairProbability: 0.6,
  overMarketProbability: 0.42,
  underMarketProbability: 0.62,
  ...COUNTS,
};

const NO_COUNTS = { sourcesAtLine: null, sourcesCounted: null, noNumberReason: 'last read too old' };

/** The `blend` of a moneyline or a spread whose number is held back because its newest read is too old. */
export const HELD_BACK_TEAM_BLEND = {
  awayFairProbability: null,
  homeFairProbability: null,
  awayMarketProbability: null,
  homeMarketProbability: null,
  ...NO_COUNTS,
};

/** The `blend` of a total whose number is held back because its newest read is too old. */
export const HELD_BACK_TOTAL_BLEND = {
  overFairProbability: null,
  underFairProbability: null,
  overMarketProbability: null,
  underMarketProbability: null,
  ...NO_COUNTS,
};

/** The same columns of a row that holds one feed's price. */
export const ONE_FEED_COLUMNS = {
  source: 'one-feed',
  away_p_novig: null,
  home_p_novig: null,
  away_p_market: null,
  home_p_market: null,
  sources_at_line: null,
  sources_counted: null,
  no_number_reason: null,
};
