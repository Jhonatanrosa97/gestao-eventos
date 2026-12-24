export const altaFrequenciaMinimumEntry = 5000;

export type EventLot = {
  lot_number: number;
  starts_on: string;
  ends_on: string | null;
  price_cents: number;
  pix_deposit_cents: number | null;
  balance_due_on: string | null;
  credit_installments: boolean;
  active_today: boolean | null;
};

export function lotPaymentMethods(lot: Pick<EventLot,'credit_installments'>) {
  return 'Pix à vista ou cartão de crédito' + (lot.credit_installments ? ' parcelado' : '');
}
