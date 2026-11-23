import assert from "node:assert/strict";
import test from "node:test";

import {
  apiCatalog,
  catalogEntrySize,
  catalogMethods,
  findCatalogEntries,
  searchCatalog,
} from "../src/catalog.js";

test("catalog exposes the bundled 12.7 method set", () => {
  assert.ok(catalogEntrySize() > 300);
  assert.ok(catalogMethods().some((method) => method.name === "GetLimits"));
  assert.ok(catalogMethods().some((method) => method.name === "ListSchedules"));
});

test("catalog search and exact lookup are case-insensitive", () => {
  const matches = searchCatalog("cluster structure", 10);
  assert.ok(matches.some((method) => method.name === "GetClusterStructure"));

  assert.ok(findCatalogEntries("getlimits").length > 0);
  assert.equal(findCatalogEntries("definitely-not-a-method").length, 0);
});

test("generated examples contain no authorization metadata", () => {
  const serialized = JSON.stringify(
    findCatalogEntries("GetAPI"),
  );
  assert.doesNotMatch(serialized, /Authorization|Basic [A-Za-z0-9+/=]{8,}/);
});

test("full API catalog fits the Worker response budget", () => {
  assert.ok(Buffer.byteLength(JSON.stringify(apiCatalog())) <= 32_768);
});
