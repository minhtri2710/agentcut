// The user cache: AGENTCUT_CACHE, else ~/.cache/agentcut. It holds what no project owns: source proxies, the HDR LUTs, downloaded models, analyses made
// with no project open, the font list, the vision helper's run dirs and the lists of held files (holds.ts). A leaf module (node: imports only).
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const userCache = () => resolve(process.env.AGENTCUT_CACHE ?? join(homedir(), ".cache", "agentcut"));
