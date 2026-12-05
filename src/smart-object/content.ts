import { renderDocument } from "../composite/compose.ts";
import { sniffFormat } from "../image-io.ts";
import { decodedImage, linkedFileData } from "../psd/pixels.ts";
import { parsePsd } from "../psd/read.ts";
import type { PsdDocument } from "../psd/model.ts";
import type { Raster } from "../raster/buffer.ts";
import { buildPyramid } from "../raster/sample.ts";
import type { Pyramid } from "../raster/sample.ts";

export type Content = { pyramid: Pyramid; width: number; height: number } | { reason: string };

const cache = new WeakMap<PsdDocument, Map<string, Content>>();

/**
 * The embedded content of a smart object source, ready to sample. An embedded PSD or PSB is
 * composed with the same compositor, so its own smart objects are rendered too. Layers that
 * share a source share the result.
 */
export function contentOf(doc: PsdDocument, sourceId: string): Content {
  const sources = cache.get(doc) ?? new Map<string, Content>();
  cache.set(doc, sources);
  let content = sources.get(sourceId);
  if (!content) {
    content = load(doc, sourceId);
    sources.set(sourceId, content);
  }
  return content;
}

function load(doc: PsdDocument, sourceId: string): Content {
  try {
    const raster = rasterOf(doc, sourceId);
    if (typeof raster === "string") return { reason: raster };
    if (raster.width === 0 || raster.height === 0) return { reason: "the content is empty" };
    return { pyramid: buildPyramid(raster), width: raster.width, height: raster.height };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The content as straight RGBA, or the reason it is not available. */
function rasterOf(doc: PsdDocument, sourceId: string): Raster | string {
  const decoded = decodedImage(doc, sourceId);
  if (decoded) return decoded;
  const data = linkedFileData(doc, sourceId);
  if (!data) return "the content is not embedded in the file";
  const format = sniffFormat(data);
  if (format === "psd") return renderDocument(parsePsd(data));
  if (format === "png" || format === "jpeg") return "the image could not be decoded";
  return "the content is not a PSD, PSB, PNG or JPEG file";
}
