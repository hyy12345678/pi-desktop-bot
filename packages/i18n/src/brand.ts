/**
 * Product name of this fork in translated strings.
 *
 * Locale files stay identical to upstream so that upstream merges do not
 * conflict; the name is swapped when a catalog is read. `brand.test.ts` keeps
 * `PRODUCT_NAME` equal to `APP_NAME` in `@pi-desktop/shared`.
 */
export const PRODUCT_NAME = "PI Bot";

const UPSTREAM_PRODUCT_NAME = /PI-Desktop/g;

export function brandText(text: string): string {
  return text.replace(UPSTREAM_PRODUCT_NAME, PRODUCT_NAME);
}

/** A copy of a catalog with every string branded. */
export function brandCatalog<T>(catalog: T): T {
  if (typeof catalog === "string") return brandText(catalog) as T;
  if (Array.isArray(catalog)) return catalog.map((item) => brandCatalog(item)) as T;
  if (!catalog || typeof catalog !== "object") return catalog;
  return Object.fromEntries(
    Object.entries(catalog).map(([key, value]) => [key, brandCatalog(value)]),
  ) as T;
}
