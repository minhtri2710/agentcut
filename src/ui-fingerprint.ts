// What src/ui/page.gen.ts was built from, as one hash: scripts/build-ui.ts stores it in the module, and `agentcut ui` run from source compares it (ui.ts).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function fingerprint(root: string, files: string[], tables: object): string {
  const h = createHash("sha256").update(JSON.stringify(tables));
  for (const f of files) {
    const at = join(root, f), text = existsSync(at) ? readFileSync(at) : null;
    h.update(`${f}\0${text?.length ?? "gone"}\0`).update(text ?? "");
  }
  return h.digest("hex");
}
