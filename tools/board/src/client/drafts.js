// Only user-edited text lives in this tab. Never persist or replay commands.
const fields = ["title", "body"];
const prefix = "assembled:text:v1:";

export function createDrafts() {
  const cards = new Map();
  const pending = new Set();
  const volatile = new Set();

  function read(id) {
    if (!cards.has(id)) {
      const draft = {};
      try {
        const stored = JSON.parse(window.sessionStorage.getItem(prefix + id));
        for (const field of fields) {
          const item = stored?.[field];
          if (typeof item?.base === "string" && typeof item.value === "string") {
            draft[field] = item;
          }
        }
      } catch {
        volatile.add(id);
      }
      cards.set(id, draft);
    }
    return cards.get(id);
  }

  function persist(id) {
    const draft = read(id);
    try {
      if (Object.keys(draft).length) window.sessionStorage.setItem(prefix + id, JSON.stringify(draft));
      else window.sessionStorage.removeItem(prefix + id);
      volatile.delete(id);
    } catch {
      volatile.add(id);
    }
  }

  function bind(task, title, body, save) {
    const id = task.id;
    const draft = read(id);
    const inputs = { title, body };
    const box = document.createElement("div");
    const note = document.createElement("p");
    note.setAttribute("role", "status");
    const compare = document.createElement("pre");
    compare.style.whiteSpace = "pre-wrap";
    const discard = document.createElement("button");
    discard.type = "button";
    discard.textContent = "Discard text draft";
    box.append(note, compare, discard);

    function refresh() {
      const conflicts = fields.filter((key) => draft[key] && draft[key].base !== task[key]);
      discard.hidden = !Object.keys(draft).length;
      save.disabled = conflicts.length > 0;
      note.textContent = volatile.has(id)
        ? "Storage unavailable. Copy your text before reloading. An older draft may remain."
        : discard.hidden ? "" : "Text draft in this tab only. Save to send to the board.";
      if (save.disabled) note.textContent += " Board text changed. Copy your edits before discarding and merging.";
      compare.hidden = !save.disabled;
      compare.textContent = conflicts.map((key) => "Board " + key + ":\n" + task[key]).join("\n");
    }

    for (const key of fields) {
      const input = inputs[key];
      if (!pending.has(id) && draft[key]?.value === task[key]) {
        delete draft[key];
        persist(id);
      }
      if (draft[key]) input.value = draft[key].value;
      input.addEventListener("input", () => {
        if (!pending.has(id) && input.value === task[key]) delete draft[key];
        else draft[key] = { base: draft[key]?.base ?? task[key] ?? "", value: input.value };
        persist(id);
        refresh();
      });
    }
    discard.addEventListener("click", () => {
      if (!window.confirm("Discard your local title and body changes?")) return;
      for (const key of fields) {
        delete draft[key];
        inputs[key].value = task[key] ?? "";
      }
      persist(id);
      refresh();
    });
    refresh();
    return box;
  }

  function expected(task, patch) {
    const base = {};
    for (const key of fields) {
      if (key in patch) base[key] = read(task.id)[key]?.base ?? task[key] ?? "";
    }
    return Object.keys(base).length ? base : undefined;
  }

  // A reply can arrive after another keystroke or after switching cards.
  function acknowledge(task, patch, base) {
    const draft = read(task.id);
    for (const key of fields) {
      const item = draft[key];
      if (!item || item.base !== base[key] || task[key] !== patch[key]) continue;
      if (item.value === task[key]) delete draft[key];
      else item.base = task[key];
    }
    persist(task.id);
  }

  // When the page was served but the API is down, recover just the edited
  // fields. Do not construct fake tasks or offer any server-side actions.
  function recover(root) {
    const message = document.createElement("p");
    message.textContent = "Board unavailable. You can edit existing text drafts here. Reload to reconnect.";
    const reload = document.createElement("button");
    reload.textContent = "Reconnect";
    reload.onclick = () => window.location.reload();
    root.replaceChildren(message, reload);
    try {
      for (const name of Object.keys(window.sessionStorage)) {
        if (!name.startsWith(prefix)) continue;
        const id = name.slice(prefix.length);
        const draft = read(id);
        for (const key of fields) {
          const item = draft[key];
          if (!item) continue;
          const label = document.createElement("label");
          label.textContent = id + " " + key;
          const input = document.createElement(key === "title" ? "input" : "textarea");
          input.value = item.value;
          input.addEventListener("input", () => {
            item.value = input.value;
            persist(id);
            if (volatile.has(id)) message.textContent = "Storage unavailable. Copy edits before reloading.";
          });
          label.append(input);
          root.append(label);
        }
      }
    } catch {
      message.textContent = "Board and tab storage unavailable. Try reconnecting.";
    }
  }

  return { bind, expected, acknowledge, pending, recover };
}
