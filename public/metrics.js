export function decimalParts(value) {
  const source = String(value ?? '').trim().replace(',', '.');
  const match = source.match(/^(-?\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const fraction = match[2] || '';
  return { units: BigInt(match[1] + fraction), digits: fraction.length };
}

function compareDecimal(value, integer) {
  const decimal = decimalParts(value);
  if (!decimal) return null;
  const boundary = BigInt(integer) * 10n ** BigInt(decimal.digits);
  return decimal.units === boundary ? 0 : decimal.units > boundary ? 1 : -1;
}

export function kpiTone(value) {
  const upper = compareDecimal(value, 100);
  if (upper === null) return '';
  if (upper >= 0) return 'kpi-high';
  return compareDecimal(value, 80) >= 0 ? 'kpi-mid' : 'kpi-low';
}

export function weightTone(value) {
  const comparison = compareDecimal(value, 100);
  if (comparison === null) return '';
  return comparison === 0 ? 'weight-full' : 'weight-alert';
}
