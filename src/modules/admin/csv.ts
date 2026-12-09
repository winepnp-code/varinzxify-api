/** CSV แบบ UTF-8 BOM (เปิดใน Excel ภาษาไทยได้) และกัน formula injection */
export function toCsv(
  rows: Record<string, unknown>[],
  columns: { name: string; label: string }[],
): string {
  const esc = (v: unknown) => {
    const s =
      v === null || v === undefined
        ? ''
        : Array.isArray(v)
          ? v.join(' | ')
          : String(v);
    // กัน CSV/Excel formula injection
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [
    '﻿' + columns.map((c) => esc(c.label)).join(','),
    ...rows.map((r) => columns.map((c) => esc(r[c.name])).join(',')),
  ].join('\r\n');
}
