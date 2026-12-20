/** A small CSV reader: quotes, doubled quotes, commas or tabs, CRLF. */
export function parseCsv(text: string): string[][] {
  const delimiter = text.split("\n", 1)[0].includes("\t") && !text.split("\n", 1)[0].includes(",") ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => v !== "")) rows.push(row);
  return rows;
}

/** CSV text as a chart's `columns` and `rows`: the first line names the columns, numbers become numbers. */
export function chartData(text: string): { columns: string[]; rows: Array<Array<string | number | null>> } {
  const [columns, ...rest] = parseCsv(text);
  if (!columns || rest.length === 0) throw new Error("The data needs a header line and at least one row.");
  const rows = rest.map((r) => columns.map((_, i) => {
    const v = (r[i] ?? "").trim();
    if (v === "") return null;
    const n = Number(v.replace(/,/g, ""));
    return i > 0 && Number.isFinite(n) ? n : v;
  }));
  return { columns, rows };
}
