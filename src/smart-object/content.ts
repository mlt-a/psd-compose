import { sniffFormat } from "../image-io.ts";
import { decodedImage, embeddedDocument, linkedFileData } from "../psd/pixels.ts";
import { parsePsd } from "../psd/read.ts";
import type { PsdDocument, SmartObjectInfo } from "../psd/model.ts";
import type { Raster } from "../raster/buffer.ts";
import { buildPyramid } from "../raster/sample.ts";
import { unpremultiply } from "./draw.ts";
import type { Pyramid } from "../raster/sample.ts";

/** Composes an embedded document. Passed in so that this module does not import the compositor. */
export type DocumentRenderer = (doc: PsdDocument) => Raster;

export type Content = { pyramid: Pyramid; width: number; height: number } | { reason: string };

/** Layers still to render from a source: the pyramid is dropped after the last one. */
type Entry = { content: Content; remaining: number };

const cache = new WeakMap<PsdDocument, Map<string, Entry>>();

/**
 * The embedded content of a smart object source, ready to sample. An embedded PSD or PSB is
 * composed with the same compositor, so its own smart objects are rendered too. Layers that
 * share a source share the result, until `releaseContent` has been called for each of them.
 */
export function contentOf(doc: PsdDocument, smart: SmartObjectInfo, render: DocumentRenderer) {
  const sources = cache.get(doc) ?? new Map<string, Entry>();
  cache.set(doc, sources);
  let entry = sources.get(smart.sourceId);
  if (!entry) {
    const content = load(doc, smart.sourceId, render);
    entry = { content, remaining: smart.sharedWith.length + 1 };
    sources.set(smart.sourceId, entry);
  }
  return entry.content;
}

/** The content of a smart object as straight RGBA, at its own size. */
export function contentRaster(
  doc: PsdDocument,
  smart: SmartObjectInfo,
  render: DocumentRenderer,
): Raster {
  const decoded = decodedImage(doc, smart.sourceId);
  if (decoded) return decoded;
  try {
    const content = contentOf(doc, smart, render);
    if ("reason" in content) throw new Error(`Cannot read the content: ${content.reason}`);
    const { width, height, data } = content.pyramid.levels[0]!;
    return { width, height, data: unpremultiply(data) };
  } finally {
    releaseContent(doc, smart);
  }
}

/** Called once a layer is rendered: its pyramid is large, and the layer render is memoized. */
export function releaseContent(doc: PsdDocument, smart: SmartObjectInfo): void {
  const sources = cache.get(doc);
  const entry = sources?.get(smart.sourceId);
  if (entry && --entry.remaining <= 0) sources?.delete(smart.sourceId);
}

/** Forgets the cached content of a source: the next render reads it again. */
export function invalidateContent(doc: PsdDocument, sourceId: string): void {
  cache.get(doc)?.delete(sourceId);
}

function load(doc: PsdDocument, sourceId: string, render: DocumentRenderer): Content {
  try {
    const raster = rasterOf(doc, sourceId, render);
    if (typeof raster === "string") return { reason: raster };
    if (raster.width === 0 || raster.height === 0) return { reason: "the content is empty" };
    return { pyramid: buildPyramid(raster), width: raster.width, height: raster.height };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The content as straight RGBA, or the reason it is not available. */
function rasterOf(doc: PsdDocument, sourceId: string, render: DocumentRenderer): Raster | string {
  const decoded = decodedImage(doc, sourceId);
  if (decoded) return decoded;
  const data = linkedFileData(doc, sourceId);
  if (!data) return "the content is not embedded in the file";
  const format = sniffFormat(data);
  if (format === "psd") return render(embeddedDocument(doc, sourceId) ?? parsePsd(data));
  if (format === "png" || format === "jpeg") return "the image could not be decoded";
  return "the content is not a PSD, PSB, PNG or JPEG file";
}

/** Size of the raster a source draws: its decoded image, or its embedded document. */
export function sourceSize(
  doc: PsdDocument,
  sourceId: string,
): { width: number; height: number } | undefined {
  const raster = decodedImage(doc, sourceId) ?? embeddedDocument(doc, sourceId);
  return raster && { width: raster.width, height: raster.height };
}
