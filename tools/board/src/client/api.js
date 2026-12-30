const TASKS_PATH = "/api/tasks";
const AGENTS_PATH = "/api/agents";
const WS_PATH = "/ws/board";
const GIT_STATUS_PATH = "/api/git/status";
const POLLER_PATH = "/api/poller";

/**
 * Identifies requests from the board UI -- i.e. from a person clicking things -- to the
 * server's human direction-approval gate (`src/lib/approvalGate.js`), and is what ends up in a
 * gated card's `approved_by` when someone drags it to Done. The counterpart value is the
 * `agent` that `scripts/agentCurl.js` stamps, which the gate refuses to approve on. Mirrors
 * `BOARD_UI_ACTOR` there; sent on every call that writes a card event (create, patch, comment,
 * attachment add/remove, delete). Not on run/cancel: those routes read no name.
 */
const ACTOR_HEADER = { "X-Board-Actor": "board-ui" };

export async function fetchTasks() {
  const res = await fetch(TASKS_PATH);
  if (!res.ok) {
    throw new Error(`GET ${TASKS_PATH} failed: ${res.status}`);
  }
  return res.json();
}

export async function fetchAgents() {
  const res = await fetch(AGENTS_PATH);
  if (!res.ok) {
    throw new Error(`GET ${AGENTS_PATH} failed: ${res.status}`);
  }
  return res.json();
}

export async function createTask(payload) {
  const res = await fetch(TASKS_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...ACTOR_HEADER },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const errPayload = await res.json().catch(() => ({}));
    throw new Error(errPayload.error || `POST ${TASKS_PATH} failed: ${res.status}`);
  }
  return res.json();
}

export async function deleteTask(id) {
  const res = await fetch(`${TASKS_PATH}/${id}`, { method: "DELETE", headers: { ...ACTOR_HEADER } });
  if (!res.ok) {
    const errPayload = await res.json().catch(() => ({}));
    throw new Error(errPayload.error || `DELETE ${TASKS_PATH}/${id} failed: ${res.status}`);
  }
  return res.json();
}

async function textHeaders(base) {
  const expected = {};
  if ("title" in base) expected.title = base.title;
  if ("body" in base) {
    const bytes = new TextEncoder().encode(base.body);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    expected.bodyHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  // HTTP headers are byte strings. Escape even surrogate pairs as JSON code units.
  const value = JSON.stringify(expected).replace(/[^\x20-\x7e]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return { "X-Board-Expected-Fields": value };
}

export async function patchTask(id, updates, base) {
  const res = await fetch(`${TASKS_PATH}/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...ACTOR_HEADER, ...(base ? await textHeaders(base) : {}) },
    body: JSON.stringify(updates)
  });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    if (base && res.status === 409 && payload.error?.startsWith("Refusing to update")) {
      throw new Error("Board text changed. Reload to compare with your draft before saving.");
    }
    throw new Error(payload.error || `PATCH ${TASKS_PATH}/${id} failed: ${res.status}`);
  }
  return res.json();
}

async function postAction(path) {
  const res = await fetch(path, { method: "POST" });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new Error(payload.error || `POST ${path} failed: ${res.status}`);
  }
  return res.json();
}

export function runTask(id) {
  return postAction(`${TASKS_PATH}/${id}/run`);
}

export function cancelTask(id) {
  return postAction(`${TASKS_PATH}/${id}/cancel`);
}

export async function addComment(id, text) {
  const path = `${TASKS_PATH}/${id}/comments`;
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...ACTOR_HEADER },
    body: JSON.stringify({ text })
  });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new Error(payload.error || `POST ${path} failed: ${res.status}`);
  }
  return res.json();
}

export async function uploadAttachment(id, file, uploadedBy) {
  const path = `${TASKS_PATH}/${id}/attachments`;
  const formData = new FormData();
  formData.append("file", file);
  if (uploadedBy) {
    formData.append("uploaded_by", uploadedBy);
  }
  // No Content-Type here on purpose -- the browser sets the multipart boundary itself. The
  // actor header is what lets the server attribute an omitted `uploaded_by` to the operator
  // rather than to an agent.
  const res = await fetch(path, { method: "POST", headers: { ...ACTOR_HEADER }, body: formData });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new Error(payload.error || `POST ${path} failed: ${res.status}`);
  }
  return res.json();
}

export async function removeAttachment(id, filename) {
  const path = `${TASKS_PATH}/${id}/attachments/${encodeURIComponent(filename)}`;
  const res = await fetch(path, { method: "DELETE", headers: { ...ACTOR_HEADER } });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new Error(payload.error || `DELETE ${path} failed: ${res.status}`);
  }
  return res.json();
}

export function attachmentDownloadUrl(id, filename) {
  return `${TASKS_PATH}/${id}/attachments/${encodeURIComponent(filename)}`;
}

export function exportBacklog(navigateTo = (url) => window.location.assign(url)) {
  navigateTo("/api/tasks/export/backlog");
}

export function exportDone(navigateTo = (url) => window.location.assign(url)) {
  navigateTo("/api/tasks/export/done");
}

export async function fetchGitStatus() {
  const res = await fetch(GIT_STATUS_PATH);
  if (!res.ok) {
    throw new Error(`GET ${GIT_STATUS_PATH} failed: ${res.status}`);
  }
  return res.json();
}

/**
 * WIP gate T-F (drain mode, spec §9), FIX ROUND 1 finding (b): the poller's own `drain` map --
 * cardId keyed, carrying each held card's blocking window and next reconsideration time (see
 * autoLaunchPoller.js's `getStatus()`) -- had no client consumer at all. This is what makes that
 * data reachable from the board UI; app.js polls it the same way it already polls git status.
 */
export async function fetchPollerStatus() {
  const res = await fetch(POLLER_PATH);
  if (!res.ok) {
    throw new Error(`GET ${POLLER_PATH} failed: ${res.status}`);
  }
  return res.json();
}

export function connectBoardSocket(onMessage) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${protocol}//${window.location.host}${WS_PATH}`);
  ws.addEventListener("message", (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    onMessage(payload);
  });
  return ws;
}
