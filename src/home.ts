// AgentCut's own state dir (feedback store, the reaper's child lists): AGENTCUT_HOME, else ~/.agentcut. A leaf module (node: imports only).
import { homedir } from "node:os";
import { join } from "node:path";

export const home = () => process.env.AGENTCUT_HOME ?? join(homedir(), ".agentcut");
