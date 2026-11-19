import { test } from "node:test";
import assert from "node:assert/strict";
import { validateMapping } from "../src/config.js";
import { dataset } from "./helpers.js";

function errorsOf(raw) {
  return validateMapping(raw).errors;
}

test("validateMapping normalizes a complete dataset and applies defaults", () => {
  const { mapping, errors } = validateMapping({
    datasets: [
      {
        ...dataset({ name: " ledger ", decimal: undefined, dimensions: undefined, delimiter: ";" }),
        filters: [
          { field: "kind", equals: "expense" },
          { field: "status", notEquals: 0 },
        ],
      },
    ],
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(mapping.datasets[0], {
    name: "ledger",
    files: "ledger/*.csv",
    format: "csv",
    delimiter: ";",
    decimal: ".",
    dateField: "date",
    dateFormat: "YYYY-MM-DD",
    valueField: "amount",
    unit: "USD",
    dimensions: [],
    filters: [
      { field: "kind", operator: "equals", value: "expense" },
      { field: "status", operator: "notEquals", value: "0" },
    ],
    metric: "spend",
  });
});

test("validateMapping rejects a non object, a missing datasets array and unknown top level keys", () => {
  assert.match(errorsOf(null)[0], /must be a JSON object/);
  assert.match(errorsOf([])[0], /must be a JSON object/);
  assert.match(errorsOf({})[0], /datasets: required/);
  assert.match(errorsOf({ datasets: [] })[0], /non-empty array/);
  assert.ok(errorsOf({ datasets: [dataset()], extra: 1 }).some((error) => /unknown field "extra"/.test(error)));
});

test("validateMapping reports each invalid dataset field with its path", () => {
  const errors = errorsOf({
    datasets: [
      {
        name: "bad name!",
        files: "/abs/*.csv",
        format: "xml",
        decimal: ";",
        dateField: "",
        dateFormat: "MM/DD/YYYY",
        valueField: 3,
        unit: " ",
        metric: null,
        dimensions: "category",
        filters: {},
        typo: true,
      },
    ],
  });
  const joined = errors.join("\n");
  for (const expected of [
    /datasets\[0\]\.name/,
    /datasets\[0\]\.files: must be relative/,
    /datasets\[0\]\.format/,
    /datasets\[0\]\.decimal/,
    /datasets\[0\]\.dateField/,
    /datasets\[0\]\.dateFormat/,
    /datasets\[0\]\.valueField/,
    /datasets\[0\]\.unit/,
    /datasets\[0\]\.metric/,
    /datasets\[0\]\.dimensions/,
    /datasets\[0\]\.filters: must be an array/,
    /unknown field "typo"/,
  ]) {
    assert.match(joined, expected);
  }
});

test("validateMapping rejects glob escapes: parent segments, drive letters, backslashes and NUL", () => {
  assert.match(errorsOf({ datasets: [dataset({ files: "../outside/*.csv" })] }).join("\n"), /"\.\." is not allowed/);
  assert.match(errorsOf({ datasets: [dataset({ files: "a/../../b.csv" })] }).join("\n"), /"\.\." is not allowed/);
  assert.match(errorsOf({ datasets: [dataset({ files: "C:/data/*.csv" })] }).join("\n"), /must be relative/);
  assert.match(errorsOf({ datasets: [dataset({ files: "a\\b.csv" })] }).join("\n"), /forward slashes/);
  assert.match(errorsOf({ datasets: [dataset({ files: "a\0b.csv" })] }).join("\n"), /invalid character/);
  assert.match(errorsOf({ datasets: [dataset({ files: "" })] }).join("\n"), /files: required/);
});

test("validateMapping validates delimiter and format combinations", () => {
  assert.match(errorsOf({ datasets: [dataset({ delimiter: "#" })] }).join("\n"), /delimiter: must be one of/);
  assert.match(errorsOf({ datasets: [dataset({ format: "json", delimiter: ";" })] }).join("\n"), /only valid for csv/);
  assert.deepEqual(errorsOf({ datasets: [dataset({ delimiter: "\t" })] }), []);
});

test("validateMapping validates filters", () => {
  const bad = (filters) => errorsOf({ datasets: [dataset({ filters })] }).join("\n");
  assert.match(bad(["x"]), /filters\[0\]: must be an object/);
  assert.match(bad([{ field: "a" }]), /exactly one of equals or notEquals/);
  assert.match(bad([{ field: "a", equals: 1, notEquals: 2 }]), /exactly one of equals or notEquals/);
  assert.match(bad([{ equals: "x" }]), /filters\[0\]\.field: required/);
  assert.match(bad([{ field: "a", equals: {} }]), /equals: must be a string, number or boolean/);
  assert.match(bad([{ field: "a", equals: "x", other: 1 }]), /unknown field "other"/);
});

test("validateMapping rejects duplicated names, metrics and dimensions", () => {
  const errors = errorsOf({
    datasets: [dataset(), dataset({ files: "b/*.csv" }), dataset({ name: "other", dimensions: ["a", "a"] }), null],
  }).join("\n");
  assert.match(errors, /datasets\[1\]\.name: duplicated dataset name "ledger"/);
  assert.match(errors, /datasets\[1\]\.metric: duplicated metric "spend"/);
  assert.match(errors, /datasets\[2\]\.dimensions: duplicated field/);
  assert.match(errors, /datasets\[3\]: must be an object/);
});
