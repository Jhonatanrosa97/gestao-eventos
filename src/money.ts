export const currency = new Intl.NumberFormat('pt-BR', {style: 'currency', currency: 'BRL'});

export function parsePrice(value: string) {
  const decimal = value.trim().replace(',', '.');
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(decimal)) return null;
  const cents = Math.round(Number(decimal) * 100);
  return cents <= 2147483647 ? cents : null;
}
