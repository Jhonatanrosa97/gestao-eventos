function cell(value: string | number) {
  // Spreadsheet apps can evaluate untrusted names as formulas when opening a CSV.
  const safe = typeof value === 'string' && /^[\s\uFEFF]*[=+\-@\t\r\n]/.test(value)
    ? "'" + value : String(value);
  return '"' + safe.replaceAll('"','""') + '"';
}

export function makeCsv(rows: readonly (readonly (string | number)[])[]) {
  return '\uFEFF' + rows.map(row => row.map(cell).join(';')).join('\r\n') + '\r\n';
}
