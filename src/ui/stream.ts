// The server's event stream, this page's one listener to the project: the state on connect and after each change, job progress, the chat.
// The browser reconnects a dropped stream by itself and the server sends the state again on connect, so a reconnected page shows the project as it
// is, and the jobs it waits on are read once (jobs.ts catchUp). Reconnect closes the stream and opens a new one (the status line's action).
import { onChatEvent, onChatMode, onProposal } from "./chat-events.ts";
import { catchUp, onJobEvent } from "./jobs.ts";
import { fail } from "./messages.ts";
import { setLink, setStreamError } from "./status.ts";
import { setState } from "./sync.ts";

let es: EventSource | undefined;

export function connect() {
  es?.close();
  const e = (es = new EventSource("/api/events"));
  e.addEventListener("open", () => { setLink("live"); catchUp(); }); // a job that ended while the stream was away sent its end to nobody
  e.addEventListener("state", (m) => { setStreamError(null); setState(JSON.parse((m as MessageEvent).data)); });
  e.addEventListener("job", (m) => { onJobEvent(JSON.parse((m as MessageEvent).data)); });
  e.addEventListener("chat", (m) => { onChatEvent(JSON.parse((m as MessageEvent).data)); });
  e.addEventListener("proposal", (m) => { onProposal(JSON.parse((m as MessageEvent).data)); });
  e.addEventListener("chatmode", (m) => { onChatMode(JSON.parse((m as MessageEvent).data)); });
  e.addEventListener("error", (m) => {
    if (es !== e) return;
    const d = (m as MessageEvent).data;
    if (d) { const err = JSON.parse(d); setStreamError(err); fail(err, true); return; } // the server could not build the state: its error names the cure
    setLink(e.readyState === EventSource.CLOSED ? "offline" : "reconnecting");
  });
}
