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

function layersWhere(layers: Layer[], keep: (layer: Layer) => boolean): Layer[] {
  const found: Layer[] = [];
  walkLayers(layers, (layer) => {
    if (keep(layer)) found.push(layer);
  });
  return found;
}

export function smartObjectsIn(layers: Layer[]): Layer[] {
  return layersWhere(layers, (layer) => !!layer.smartObject);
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

/** Layers that are visible themselves, with every ancestor. */
function visibleLayers(layers: Layer[], parentVisible = true, found = new Set<Layer>()) {
  for (const layer of layers) {
    const visible = parentVisible && layer.visible;
    if (visible) found.add(layer);
    if (layer.children) visibleLayers(layer.children, visible, found);
  }
  return found;
}

function parseId(selector: string): number | undefined {
  const byId = /^id:(\d+)$/.exec(selector);
  return byId ? Number(byId[1]) : undefined;
}

/** `id:<n>` names one layer. Otherwise every layer whose smart object selector or name matches. */
function matching(layers: Layer[], selector: string): Layer[] {
  const id = parseId(selector);
  if (id !== undefined) return layers.filter((layer) => layer.id === id);
  return layers.filter((layer) => layer.selector === selector || layer.name === selector);
}

const LIST_MAX = 20;

function list(layers: Layer[]): string {
  const shown = layers.slice(0, LIST_MAX).map((l) => `"${l.selector ?? l.name}" (id:${l.id})`);
  if (layers.length > LIST_MAX) shown.push(`and ${layers.length - LIST_MAX} more`);
  return shown.join(", ") || "none";
}

function ambiguous(selector: string, candidates: Layer[], why = ""): SelectorError {
  return new SelectorError(
    `Ambiguous selector "${selector}"${why}, use one of: ${list(candidates)}`,
  );
}

/** The one layer among `layers` that a selector names. No match or several is an error. */
function resolveAmong(layers: Layer[], selector: string, what: string): Layer {
  const matches = matching(layers, selector);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw ambiguous(selector, matches);
  throw new SelectorError(`No ${what} matches "${selector}". Available: ${list(layers)}`);
}

/**
 * The smart objects a selector designates. `id:<n>` and `name#n` name one. A bare name shared by
 * several smart objects designates the visible ones: an error when none is visible.
 */
export function resolveSelector(doc: PsdDocument, selector: string): Layer[] {
  const objects = smartObjects(doc);
  const sameName = objects.filter((layer) => layer.name === selector);
  if (sameName.length < 2) return [resolveAmong(objects, selector, "smart object")];
  const visible = visibleLayers(doc.layers);
  const shown = sameName.filter((layer) => visible.has(layer));
  if (shown.length > 0) return shown;
  throw ambiguous(selector, sameName, ": none of the smart objects with this name is visible");
}

/** Finds any layer, group or not. A name shared by several layers is an error that lists them. */
export function resolveLayer(doc: PsdDocument, selector: string): Layer {
  return resolveAmong(
    layersWhere(doc.layers, () => true),
    selector,
    "layer",
  );
}

export function fillLayers(doc: PsdDocument): Layer[] {
  return layersWhere(doc.layers, (layer) => layer.kind === "fill");
}

/** Finds a fill layer (`kind === "fill"`, of any type). It has no `name#n`: a name or `id:<n>`. */
export function resolveFill(doc: PsdDocument, selector: string): Layer {
  return resolveAmong(fillLayers(doc), selector, "fill layer");
}

/**
 * What `--replace` targets: the smart objects a selector designates, else one fill layer. So a
 * smart object wins a name shared with a fill layer, and `id:<n>` reaches either.
 */
export function resolveReplaceTarget(doc: PsdDocument, selector: string): Layer[] {
  const objects = smartObjects(doc);
  if (matching(objects, selector).length > 0) return resolveSelector(doc, selector);
  const fills = fillLayers(doc);
  if (matching(fills, selector).length > 0) return [resolveAmong(fills, selector, "fill layer")];
  throw new SelectorError(
    `No smart object or fill layer matches "${selector}". Smart objects: ${list(objects)}. Fill layers: ${list(fills)}`,
  );
}
