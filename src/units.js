// Length helpers. Lengths are stored in inches.
// Accepts: 10' 6", 10'6", 10'-6 1/2", 126", 126 in, 10.5', 10 ft, 10ft 6in, or a bare number
// (bare numbers use the default unit: 'in' or 'ft').
function parseFrac(s) {
  s = s.trim();
  if (!s) return 0;
  let total = 0;
  for (const part of s.split(/[\s-]+/)) {
    if (!part) continue;
    if (part.includes('/')) {
      const [a, b] = part.split('/').map(Number);
      if (!b || isNaN(a) || isNaN(b)) return NaN;
      total += a / b;
    } else {
      const n = Number(part);
      if (isNaN(n)) return NaN;
      total += n;
    }
  }
  return total;
}

function parseLength(input, defaultUnit = 'in') {
  if (input === null || input === undefined) return NaN;
  if (typeof input === 'number') return defaultUnit === 'ft' ? input * 12 : input;
  let s = String(input).trim().toLowerCase();
  if (!s) return NaN;
  s = s.replace(/’|′/g, "'").replace(/”|″|''/g, '"')
    .replace(/\s*(feet|foot|ft)\b\.?/g, "'")
    .replace(/\s*(inches|inch|in)\b\.?/g, '"');
  const m = s.match(/^([\d.]+)\s*'\s*-?\s*(.*?)\s*"?\s*$/);
  if (m) {
    const ft = Number(m[1]);
    const inch = parseFrac(m[2] || '');
    if (isNaN(ft) || isNaN(inch)) return NaN;
    return ft * 12 + inch;
  }
  const hasIn = s.endsWith('"');
  const v = parseFrac(s.replace(/"$/, ''));
  if (isNaN(v)) return NaN;
  if (hasIn) return v;
  return defaultUnit === 'ft' ? v * 12 : v;
}

function gcd(a, b) { return b ? gcd(b, a % b) : a; }

function formatLength(inches) {
  const n = Number(inches);
  if (!isFinite(n) || n <= 0) return '';
  let sixteenths = Math.round(n * 16);
  let ft = Math.floor(sixteenths / (12 * 16));
  sixteenths -= ft * 12 * 16;
  const whole = Math.floor(sixteenths / 16);
  const frac = sixteenths % 16;
  let inStr = String(whole);
  if (frac) {
    const g = gcd(frac, 16);
    inStr += `-${frac / g}/${16 / g}`;
  }
  if (ft === 0) return `${inStr}"`;
  return `${ft}' ${inStr}"`;
}

const linearFeet = (lengthIn, qty) => (Number(lengthIn) * Number(qty)) / 12;
const fmtNum = (n, d = 1) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

const Units = { parseLength, formatLength, linearFeet, fmtNum };
if (typeof module !== 'undefined' && module.exports) module.exports = Units; else window.Units = Units; // shared with the browser
