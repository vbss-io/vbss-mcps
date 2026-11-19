import { test } from "node:test";
import assert from "node:assert/strict";
import { csvToRecords, detectDelimiter, parseCsv, stripBom } from "../src/csv.js";

test("parseCsv handles quotes, escaped quotes, delimiters and newlines inside quotes", () => {
  const rows = parseCsv('a,b,c\n"x, y","he said ""hi""","line1\nline2"\n');
  assert.deepEqual(rows, [
    ["a", "b", "c"],
    ["x, y", 'he said "hi"', "line1\nline2"],
  ]);
});

test("parseCsv handles CRLF, lone CR, blank lines and a missing final newline", () => {
  assert.deepEqual(parseCsv("a,b\r\n1,2\r\n\r\n3,4"), [["a", "b"], ["1", "2"], ["3", "4"]]);
  assert.deepEqual(parseCsv("a,b\r1,2\r"), [["a", "b"], ["1", "2"]]);
});

test("parseCsv keeps empty fields and a quoted empty single column", () => {
  assert.deepEqual(parseCsv("a,,c\n,,\n"), [["a", "", "c"], ["", "", ""]]);
  assert.deepEqual(parseCsv('""\n'), [[""]]);
  assert.deepEqual(parseCsv('a,""'), [["a", ""]]);
});

test("parseCsv supports the semicolon delimiter and treats stray quotes literally", () => {
  assert.deepEqual(parseCsv("a;b\n1,5;x", ";"), [["a", "b"], ["1,5", "x"]]);
  assert.deepEqual(parseCsv('ab"c,d'), [['ab"c', "d"]]);
  assert.deepEqual(parseCsv('"ab"c,d'), [["abc", "d"]]);
});

test("parseCsv strips a BOM and rejects an unterminated quote with its line", () => {
  assert.deepEqual(parseCsv("﻿a,b\n1,2"), [["a", "b"], ["1", "2"]]);
  assert.equal(stripBom("﻿x"), "x");
  assert.equal(stripBom("x"), "x");
  assert.throws(() => parseCsv('a,b\n1,"oops\n2,3'), /unterminated quoted field starting at line 2/);
});

test("detectDelimiter picks the most frequent candidate in the header and ignores quoted ones", () => {
  assert.equal(detectDelimiter("a;b;c\n1,2,3"), ";");
  assert.equal(detectDelimiter("a,b,c"), ",");
  assert.equal(detectDelimiter("a\tb\tc"), "\t");
  assert.equal(detectDelimiter("a|b|c"), "|");
  assert.equal(detectDelimiter('"a,b,c";d'), ";");
  assert.equal(detectDelimiter("single"), ",");
  assert.equal(detectDelimiter("\n\nx;y"), ";");
  assert.equal(detectDelimiter("﻿x;y"), ";");
  assert.equal(detectDelimiter(""), ",");
});

test("csvToRecords maps rows to header fields and skips blank ones", () => {
  const { header, records, malformed } = csvToRecords(" date ; amount ;\n2026-01-01;1,5;\n ; ;\n2026-01-02;2;\n");
  assert.deepEqual(header, ["date", "amount"]);
  assert.equal(records.length, 2);
  assert.equal(malformed, 0);
  assert.equal(records[0].values.date, "2026-01-01");
  assert.equal(records[0].values.amount, "1,5");
  assert.deepEqual(records.map((record) => record.row), [1, 2]);
  assert.equal(records[1].values.amount, "2");
});

test("csvToRecords skips and counts rows with more or fewer cells than the header", () => {
  const { records, malformed } = csvToRecords("date,amount\n2026-01-01,1\n2026-01-02,2,extra\n2026-01-03\n2026-01-04,4\n");
  assert.equal(malformed, 2);
  assert.deepEqual(records.map((record) => [record.row, record.values.amount]), [[1, "1"], [4, "4"]]);
});

test("csvToRecords on an empty file yields no header and no records", () => {
  assert.deepEqual(csvToRecords(""), { header: [], records: [], malformed: 0 });
});

test("csvToRecords honors an explicit delimiter over detection", () => {
  const { records } = csvToRecords("a;b,c\n1;2,3", ",");
  assert.equal(records[0].values["a;b"], "1;2");
});
