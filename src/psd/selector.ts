import type { Layer, PsdDocument } from "./model.ts";

export function walkLayers<T extends { children?: T[] }>(
  layers: T[],
  visit: (layer: T) => void,
): void {
  for (const layer of layers) {
    visit(layer);
    if (layer.children) walkLayers(layer.children, visit);
  }
}

export function smartObjectsIn(layers: Layer[]): Layer[] {
  const found: Layer[] = [];
  walkLayers(layers, (layer) => {
    if (layer.smartObject) found.push(layer);
  });
  return found;
}

export function smartObjects(doc: PsdDocument): Layer[] {
  return smartObjectsIn(doc.layers);
}

/** Gives each smart object a unique selector: its name, `name#n` for duplicates, in panel order. */
export function assignSelectors(layers: Layer[]): void {
  const objects = smartObjectsIn(layers);
  const counts = new Map<string, number>();
  for (const layer of objects) counts.set(layer.name, (counts.get(layer.name) ?? 0) + 1);
  // A unique name keeps its selector: duplicates skip any `name#n` that would collide with it.
  const taken = new Set(objects.filter((l) => counts.get(l.name) === 1).map((l) => l.name));
  const seen = new Map<string, number>();
  for (const layer of objects) {
    if (counts.get(layer.name) === 1) {
      layer.selector = layer.name;
      continue;
    }
    let n = seen.get(layer.name) ?? 0;
    do n++;
    while (taken.has(`${layer.name}#${n}`));
    seen.set(layer.name, n);
    layer.selector = `${layer.name}#${n}`;
  }
}

export class SelectorError extends Error {}

export function resolveSelector(doc: PsdDocument, selector: string): Layer {
  const objects = smartObjects(doc);
  const byId = /^id:(\d+)$/.exec(selector);
  if (byId) {
    const found = objects.find((layer) => layer.id === Number(byId[1]));
    if (!found) throw new SelectorError(`No smart object with ${selector}`);
    return found;
  }
  const exact = objects.filter((layer) => layer.selector === selector);
  if (exact.length === 1) return exact[0]!;
  const sameName = objects.filter((layer) => layer.name === selector);
  if (sameName.length > 1) {
    const candidates = sameName.map((layer) => `"${layer.selector}" (id:${layer.id})`).join(", ");
    throw new SelectorError(`Ambiguous selector "${selector}", use one of: ${candidates}`);
  }
  const available = objects.map((layer) => `"${layer.selector}"`).join(", ") || "none";
  throw new SelectorError(`No smart object matches "${selector}". Available: ${available}`);
}

/**
 * Finds any layer, group or not, by `id:<n>`, smart object selector or name. A name shared by
 * several layers is an error that lists them.
 */
export function resolveLayer(doc: PsdDocument, selector: string): Layer {
  const all: Layer[] = [];
  walkLayers(doc.layers, (layer) => all.push(layer));
  const byId = /^id:(\d+)$/.exec(selector);
  if (byId) {
    const found = all.find((layer) => layer.id === Number(byId[1]));
    if (!found) throw new SelectorError(`No layer with ${selector}`);
    return found;
  }
  const matches = all.filter((layer) => layer.selector === selector || layer.name === selector);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const candidates = matches.map((l) => `"${l.selector ?? l.name}" (id:${l.id})`).join(", ");
    throw new SelectorError(`Ambiguous selector "${selector}", use one of: ${candidates}`);
  }
  throw new SelectorError(`No layer matches "${selector}"`);
}
