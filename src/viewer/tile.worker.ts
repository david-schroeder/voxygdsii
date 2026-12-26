import { connectTile, type Conductors, type TileJob, type TileNets } from "./tile-nets";

/** The first message has what is the same for all tiles. Each of the others has one tile. */
export type TileRequest =
  { kind: "start"; conductors: Conductors } | { kind: "connect"; job: TileJob };

export type TileReply = { kind: "nets"; nets: TileNets } | { kind: "error"; error: string };

let conductors: Conductors | null = null;

self.onmessage = ({ data }: MessageEvent<TileRequest>) => {
  const reply = (message: TileReply) => self.postMessage(message);
  try {
    if (data.kind === "start") conductors = data.conductors;
    else reply({ kind: "nets", nets: connectTile(conductors!, data.job) });
  } catch (error) {
    reply({ kind: "error", error: error instanceof Error ? error.message : String(error) });
  }
};
