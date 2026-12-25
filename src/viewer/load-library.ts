import type { Pdk } from "@/pdk";

import type { CellLibrary } from "./cell-library";
import type { LibraryReply, LibraryRequest } from "./library.worker";

const libraries = new Map<string, Promise<CellLibrary>>();

/** Loads and packs a PDK's standard cells in the background. Each PDK is only loaded once. */
export function loadCellLibrary(pdk: Pdk): Promise<CellLibrary> {
  let library = libraries.get(pdk.id);
  if (!library) {
    library = read(pdk).catch((error: Error) => {
      throw new Error(`Could not load the ${pdk.tech.name} cells (${error.message})`);
    });
    libraries.set(pdk.id, library);
    // Let the next call try again after a failure.
    library.catch(() => libraries.delete(pdk.id));
  }
  return library;
}

function read({ cells, tech }: Pdk): Promise<CellLibrary> {
  const worker = new Worker(new URL("./library.worker.ts", import.meta.url), { type: "module" });
  const library = new Promise<CellLibrary>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<LibraryReply>) => {
      if (data.kind === "library") resolve(data.library);
      else reject(new Error(data.error));
    };
    worker.onerror = ({ message }) => reject(new Error(message || "the worker failed"));
    // The worker may have another base address than the page.
    const request: LibraryRequest = { url: new URL(cells, location.href).href, tech };
    worker.postMessage(request);
  });
  return library.finally(() => worker.terminate());
}
