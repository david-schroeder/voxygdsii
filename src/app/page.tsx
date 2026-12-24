import { existsSync } from "node:fs";
import { join } from "node:path";

import { Viewer } from "@/components/viewer";
import { PDKS } from "@/pdk";

export default function Home() {
  // Designs aren't part of the repository, so only offer those that are there.
  const designs = PDKS.flatMap((pdk) => pdk.designs.map(({ url }) => url)).filter((url) =>
    existsSync(join(process.cwd(), "public", url)),
  );
  return (
    <main>
      <Viewer designs={designs} />
    </main>
  );
}
