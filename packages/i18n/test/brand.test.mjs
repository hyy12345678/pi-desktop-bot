import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { brandCatalog, PRODUCT_NAME } from "../src/brand.ts";
import { catalogs, en, flattenCatalog } from "../src/index.ts";

test("the translated product name is the application name", () => {
  const protocol = readFileSync(new URL("../../shared/src/protocol.ts", import.meta.url), "utf8");
  assert.equal(PRODUCT_NAME, protocol.match(/APP_NAME = "([^"]+)"/)?.[1]);
});

test("catalogs shown to users carry the fork's product name", () => {
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const text = Object.values(flattenCatalog(catalog)).join("\n");
    assert.ok(text.includes(PRODUCT_NAME), locale);
    assert.ok(!text.includes("PI-Desktop"), locale);
  }
});

test("flattening a raw locale module brands its strings", () => {
  assert.equal(flattenCatalog(en)["app.shellName"], PRODUCT_NAME);
});

test("branding copies a catalog and leaves the source untouched", () => {
  const source = { a: { b: "PI-Desktop and PI-Desktop" }, c: ["PI-Desktop"] };
  assert.deepEqual(brandCatalog(source), { a: { b: "PI Bot and PI Bot" }, c: ["PI Bot"] });
  assert.equal(source.a.b, "PI-Desktop and PI-Desktop");
});
