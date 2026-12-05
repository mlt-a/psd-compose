import type { Layer, PsdDocument } from "./model.ts";

export function walkLayers(layers: Layer[], visit: (layer: Layer) => void): void {
  for (const layer of layers) {
    visit(layer);
    if (layer.children) walkLayers(layer.children, visit);
  }
}

export function smartObjects(doc: PsdDocument): Layer[] {
  const found: Layer[] = [];
  walkLayers(doc.layers, (layer) => {
    if (layer.smartObject) found.push(layer);
  });
  return found;
}

/** Gives each smart object a unique selector: its name, `name#n` for duplicates, in panel order. */
export function assignSelectors(layers: Layer[]): void {
  const objects: Layer[] = [];
  walkLayers(layers, (layer) => {
    if (layer.smartObject) objects.push(layer);
  });
  const counts = new Map<string, number>();
  for (const layer of objects) counts.set(layer.name, (counts.get(layer.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const layer of objects) {
    if (counts.get(layer.name) === 1) {
      layer.selector = layer.name;
      continue;
    }
    const n = (seen.get(layer.name) ?? 0) + 1;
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
