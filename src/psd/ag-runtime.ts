import { initializeCanvas } from "ag-psd";

// ag-psd allocates 8-bit pixel buffers through a canvas. Node has none: plain arrays do the job.
// Importing this module is enough, and it only runs once.
initializeCanvas(
  () => {
    throw new Error("canvas is not available in Node");
  },
  // The cast skips the DOM ImageData members (colorSpace, ...) that ag-psd never reads.
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as never,
);
