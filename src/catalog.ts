import type { CatalogEntry } from "./generated/catalog.js";
import { catalog } from "./generated/catalog.js";

export interface CatalogMethodSummary {
  name: string;
  categories: string[];
  variantCount: number;
}

function normalized(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}

function searchable(value: string): string {
  return normalized(
    value
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .replace(/[^a-zA-Z0-9]+/g, " "),
  ).replace(/\s+/g, " ");
}

export function findCatalogEntries(method: string): readonly CatalogEntry[] {
  const wanted = normalized(method);
  return catalog.filter((entry) => normalized(entry.name) === wanted);
}

export function catalogMethods(): CatalogMethodSummary[] {
  const methods = new Map<string, CatalogMethodSummary>();

  for (const entry of catalog) {
    const current = methods.get(entry.name);
    if (current) {
      current.variantCount += 1;
      if (!current.categories.includes(entry.category)) {
        current.categories.push(entry.category);
      }
      continue;
    }

    methods.set(entry.name, {
      name: entry.name,
      categories: [entry.category],
      variantCount: 1,
    });
  }

  return [...methods.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

export function apiCatalog() {
  const methods = catalogMethods();
  return {
    apiVersion: "12.7",
    uniqueMethodCount: methods.length,
    catalogEntryCount: catalogEntrySize(),
    methods,
  };
}

export function searchCatalog(query: string, limit = 20): CatalogMethodSummary[] {
  const wanted = searchable(query);
  if (!wanted) return catalogMethods().slice(0, limit);
  const terms = wanted.split(" ");

  return catalogMethods()
    .map((method) => {
      const entries = findCatalogEntries(method.name);
      const haystack = searchable(
        [
          method.name,
          ...method.categories,
          ...entries.map((entry) => entry.label),
        ].join(" "),
      );
      const searchableName = searchable(method.name);
      const score = searchableName.startsWith(wanted)
        ? 0
        : searchableName.includes(wanted)
          ? 1
          : 2;
      return { method, haystack, score };
    })
    .filter((candidate) =>
      terms.every((term) => candidate.haystack.includes(term)),
    )
    .sort(
      (left, right) =>
        left.score - right.score ||
        left.method.name.localeCompare(right.method.name),
    )
    .slice(0, limit)
    .map((candidate) => candidate.method);
}

export function catalogEntrySize(): number {
  return catalog.length;
}
