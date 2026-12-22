/* Shared ORDER BY pieces so every list shows in the same order.
 * Names sort A–Z ignoring case. Size labels sort by their numbers (6x8, 8x12, 10x12, 10x16 …)
 * so "10x12" doesn't land before "6x8" the way plain text sorting would put it. */

/** A–Z, case-insensitive. */
const byName = (col) => `lower(${col})`;

/** Width, then length, then the label text for anything that isn't "WxL". */
const bySize = (col) => [
  `NULLIF(substring(${col} from '^\\s*(\\d+)'), '')::numeric NULLS LAST`,
  `NULLIF(substring(${col} from '^\\s*\\d+\\s*[xX×]\\s*(\\d+)'), '')::numeric NULLS LAST`,
  `lower(${col})`,
].join(', ');

module.exports = { byName, bySize };
