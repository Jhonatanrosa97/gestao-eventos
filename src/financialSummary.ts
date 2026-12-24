export type FinancialTotals = {
  total: number;
  confirmed_cents: number;
  pending_cents: number;
  balance_cents: number;
  excess_cents: number;
};

export function expectedCents(totals: FinancialTotals) {
  return totals.confirmed_cents + totals.balance_cents - totals.excess_cents;
}
