export function parseStockLetter(value: unknown): string | null {
  const letter = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z0-9]$/.test(letter) ? letter : null;
}

export function stockLetterFilterCondition(value: unknown): Record<string, unknown> | null {
  const letter = parseStockLetter(value);
  if (!letter) return null;
  return { 'vehicle.stock': { $regex: `^\\s*${letter}`, $options: 'i' } };
}

export const stockLetterCountsStages = [
  { $match: { 'vehicle.stock': { $type: 'string', $regex: '\\S' } } },
  { $group: { _id: { $toUpper: { $substrCP: [{ $trim: { input: '$vehicle.stock' } }, 0, 1] } }, count: { $sum: 1 } } },
];

export function stockLetterCountsFrom(rows: Array<{ _id?: unknown; count?: unknown }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const letter = parseStockLetter(row?._id);
    const count = Number(row?.count) || 0;
    if (letter && count > 0) counts[letter] = (counts[letter] || 0) + count;
  }
  return counts;
}
