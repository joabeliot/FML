export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export const format = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
