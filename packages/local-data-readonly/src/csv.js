import { OwnError } from "./safe.js";

const BOM = "﻿";
const CANDIDATES = [",", ";", "\t", "|"];

export function stripBom(text) {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

export function detectDelimiter(text) {
  const source = stripBom(text);
  const counts = new Map(CANDIDATES.map((candidate) => [candidate, 0]));
  let inQuotes = false;
  let seenContent = false;
  for (const ch of source) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      seenContent = true;
    } else if (!inQuotes && (ch === "\n" || ch === "\r")) {
      if (seenContent) break;
    } else {
      seenContent = true;
      if (!inQuotes && counts.has(ch)) counts.set(ch, counts.get(ch) + 1);
    }
  }
  let best = ",";
  let bestCount = 0;
  for (const candidate of CANDIDATES) {
    if (counts.get(candidate) > bestCount) {
      best = candidate;
      bestCount = counts.get(candidate);
    }
  }
  return best;
}

export function parseCsv(text, delimiter = ",") {
  const source = stripBom(text);
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let inQuotes = false;
  let line = 1;
  let quoteLine = 1;

  const endField = () => {
    row.push(field);
    field = "";
    quoted = false;
  };
  const endRow = () => {
    const blank = row.length === 0 && field === "" && !quoted;
    endField();
    if (!blank) rows.push(row);
    row = [];
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line += 1;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "" && !quoted) {
      inQuotes = true;
      quoted = true;
      quoteLine = line;
    } else if (ch === delimiter) {
      endField();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && source[i + 1] === "\n") i += 1;
      endRow();
      line += 1;
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new OwnError(`unterminated quoted field starting at line ${quoteLine}`);
  if (row.length > 0 || field !== "" || quoted) endRow();
  return rows;
}

export function csvToRecords(text, delimiter) {
  const rows = parseCsv(text, delimiter ?? detectDelimiter(text));
  if (rows.length === 0) return { header: [], records: [], malformed: 0 };
  const header = rows[0].map((name) => name.trim());
  const records = [];
  let malformed = 0;
  let rowNumber = 0;
  for (let index = 1; index < rows.length; index += 1) {
    const cells = rows[index];
    if (cells.every((cell) => cell.trim() === "")) continue;
    rowNumber += 1;
    if (cells.length !== header.length) {
      malformed += 1;
      continue;
    }
    const values = Object.create(null);
    header.forEach((name, column) => {
      if (name !== "") values[name] = cells[column];
    });
    records.push({ row: rowNumber, values });
  }
  return { header: header.filter((name) => name !== ""), records, malformed };
}
