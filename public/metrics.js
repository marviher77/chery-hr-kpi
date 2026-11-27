export function decimalParts(value) {
  const source = String(value ?? '').trim().replace(',', '.');
  const match = source.match(/^(-?\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const fraction = match[2] || '';
  return { units: BigInt(match[1] + fraction), digits: fraction.length };
}

function compareDecimal(left, right) {
  const first = decimalParts(left), second = decimalParts(right);
  if (!first || !second) return null;
  const digits = Math.max(first.digits, second.digits);
  const value = first.units * 10n ** BigInt(digits - first.digits);
  const boundary = second.units * 10n ** BigInt(digits - second.digits);
  return value === boundary ? 0 : value > boundary ? 1 : -1;
}

export function kpiTone(value) {
  const upper = compareDecimal(value, 100);
  if (upper === null) return '';
  if (upper >= 0) return 'kpi-high';
  return compareDecimal(value, 80) >= 0 ? 'kpi-mid' : 'kpi-low';
}

export function weightTone(value, { target = 100 } = {}) {
  const comparison = compareDecimal(value, target);
  if (comparison === null) return '';
  return comparison === 0 ? 'weight-full' : 'weight-alert';
}

export function completionTone(value) {
  const comparison = compareDecimal(value, 100);
  if (comparison === null) return '';
  return comparison === 0 ? 'weight-full' : comparison < 0 ? 'kpi-low' : 'kpi-high';
}

export function contributionTone(value, weight) {
  const comparison = compareDecimal(value, weight);
  if (!comparison) return '';
  return comparison < 0 ? 'kpi-low' : 'kpi-high';
}
