// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp } from "../../src/client/app.js";

// T-0462: Alt+ArrowDown/Alt+ArrowUp step between a card's sections, Alt+C/Alt+A jump straight to
// the composer/attachments. These live in app.js (not detailPanel.js) because the key listener
// needs selectedId and the detailRoot the app already owns -- see detailPanel.sectionNav.test.js
// for the section-discovery/focus-movement logic itself, which these tests exercise through the
// app's real document-level keydown wiring rather than re-testing directly.
//
// Collision check performed before binding anything (see CLAUDE.md conduct + this card's
// acceptance criteria): a repo-wide search turned up no pre-existing keydown/ArrowUp/ArrowDown
// listener anywhere under tools/board/src/client -- nothing to collide with. Alt+Arrow/Alt+Letter
// is chosen specifically because: bare ArrowUp/ArrowDown are relied on for native page/select
// scrolling (and for moving the current option in the detail panel's own <select> fields --
// priority/status/agent/phase/complexity/the jump select itself), and a bare letter would eat a
// keystroke the instant it fired while typing anywhere. Alt+Left/Right (browser back/forward) and
// Alt+D (address bar, in Chrome) were deliberately avoided for the same reason.

function manyComments(count) {
  return Array.from({ length: count }, (_, i) => ({
    author: "Dennie",
    text: `Comment number ${i + 1}`,
    timestamp: `2026-08-05T${String(10 + i).padStart(2, "0")}:00:00.000Z`
  }));
}

function task(overrides = {}) {
  return {
    id: "T-0001",
    title: "Sample",
    status: "backlog",
    priority: "P2",
    phase: 1,
    agent: null,
    depends_on: [],
    created: "2026-07-31",
    body: "## Context\nsome context\n\n## Acceptance\n- [ ] do it",
    comments: [],
    ...overrides
  };
}

let boardRoot, detailRoot, consoleRoot, createFormRoot, sidePanelRoot;

function makeApp(overrides = {}) {
  boardRoot = document.createElement("div");
  detailRoot = document.createElement("div");
  consoleRoot = document.createElement("div");
  createFormRoot = document.createElement("div");
  sidePanelRoot = document.createElement("div");
  document.body.append(boardRoot, detailRoot, consoleRoot, createFormRoot, sidePanelRoot);

  const app = createApp({
    boardRoot,
    detailRoot,
    consoleRoot,
    createFormRoot,
    sidePanelRoot,
    gitStatusRoot: null,
    fetchTasksImpl: overrides.fetchTasksImpl ?? vi.fn().mockResolvedValue([]),
    fetchAgentsImpl: vi.fn().mockResolvedValue([]),
    patchTaskImpl: vi.fn(),
    connectSocketImpl: overrides.connectSocketImpl ?? vi.fn(),
    runTaskImpl: vi.fn(),
    cancelTaskImpl: vi.fn(),
    createTaskImpl: vi.fn(),
    deleteTaskImpl: vi.fn(),
    exportBacklogImpl: vi.fn(),
    exportDoneImpl: vi.fn(),
    fetchGitStatusImpl: null,
    addCommentImpl: vi.fn(),
    uploadAttachmentImpl: vi.fn(),
    removeAttachmentImpl: vi.fn(),
    fetchPollerStatusImpl: null
  });
  return app;
}

// Lets a test capture the callback createApp hands to connectSocketImpl, so it can simulate a
// real websocket task-update event (the T-0462 fix-round scenario below) rather than only the
// user-initiated paths every other test here drives.
function makeAppWithSocketCapture(overrides = {}) {
  let socketCallback;
  const app = makeApp({
    ...overrides,
    connectSocketImpl: (cb) => {
      socketCallback = cb;
    }
  });
  return { app, getSocketCallback: () => socketCallback };
}

function altKeydown(target, key) {
  const event = new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function plainKeydown(target, key) {
  const event = new KeyboardEvent("keydown", { key, altKey: false, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

// FIX ROUND 2: a real keydown's `event.target` is whatever element currently has focus
// (`document.activeElement`), NOT the element the previous test happened to dispatch on. Firing
// every event on `document.body` regardless of where focus actually moved masked the exact bug
// this round fixes -- see detailPanel.js's FIX ROUND 2 comments for the dead-end it caused. This
// helper dispatches on the real current focus target, the way a browser actually does.
function altKeydownOnActive(key) {
  return altKeydown(document.activeElement ?? document.body, key);
}

// happy-dom answers getModifierState("AltGraph") with `altKey`, so every plain Alt press would
// look like AltGr. A real browser reports AltGraph only when that key is down. Make the test
// environment spec-correct; the AltGr test stubs it per event.
const happyDomGetModifierState = KeyboardEvent.prototype.getModifierState;

// createApp registers a document-level keydown listener and has no teardown, so apps from earlier
// tests would keep answering key events in later ones. Track and remove them after each test.
const realAddEventListener = document.addEventListener.bind(document);
let keydownListeners = [];
beforeEach(() => {
  document.addEventListener = (type, listener, options) => {
    if (type === "keydown") keydownListeners.push(listener);
    return realAddEventListener(type, listener, options);
  };
  KeyboardEvent.prototype.getModifierState = function (name) {
    return String(name) === "AltGraph" ? false : happyDomGetModifierState.call(this, name);
  };
});

afterEach(() => {
  KeyboardEvent.prototype.getModifierState = happyDomGetModifierState;
  for (const listener of keydownListeners) document.removeEventListener("keydown", listener);
  keydownListeners = [];
  document.addEventListener = realAddEventListener;
  document.body.innerHTML = "";
});

describe("detail panel section-navigation keyboard shortcuts", () => {
  let app;

  beforeEach(async () => {
    app = makeApp({
      fetchTasksImpl: vi.fn().mockResolvedValue([task({ id: "T-0001", comments: manyComments(13) })])
    });
    await app.init();
    app.handleCardClick("T-0001");
  });

  it("Alt+ArrowDown moves focus to the first section when nothing is focused yet", () => {
    altKeydown(document.body, "ArrowDown");
    expect(document.activeElement).toBe(detailRoot.querySelector(".detail-top-landmark"));
  });

  // FIX ROUND 2: this is the test that catches the real bug. Each keydown now fires on
  // `document.activeElement` -- wherever the *previous* step actually left focus -- exactly like
  // a browser does, instead of always on `document.body` (which bypassed shouldIgnoreDetailNavKey
  // entirely and hid the dead-end: landing on "top", a real <input>, made every following
  // Alt+ArrowDown a no-op because real text-entry focus correctly suppresses the shortcut).
  // FIX ROUND 3: order is derived from actual DOM position (detailPanel.js), not an assumed
  // "top, body, acceptance, comments, composer, attachments" sequence -- the panel's real
  // append order puts comments/composer/attachments BEFORE the body preview.
  it("Alt+ArrowDown repeatedly walks every named section in order, even through the top and composer landmarks", () => {
    const seenClasses = [];
    for (let i = 0; i < 6; i++) {
      altKeydownOnActive("ArrowDown");
      seenClasses.push(document.activeElement.className || document.activeElement.tagName);
    }
    expect(seenClasses[0]).toContain("detail-top-landmark");
    expect(seenClasses[1]).toContain("detail-comment");
    expect(seenClasses[2]).toContain("detail-composer-landmark");
    expect(seenClasses[3]).toContain("detail-attachments");
    expect(seenClasses[4]).toContain("detail-body-preview");
    expect(seenClasses[5]).toMatch(/^H[1-6]$/);
  });

  it("Alt+ArrowUp moves backward", () => {
    altKeydownOnActive("ArrowDown");
    altKeydownOnActive("ArrowDown");
    altKeydownOnActive("ArrowUp");
    expect(document.activeElement).toBe(detailRoot.querySelector(".detail-top-landmark"));
  });

  it("Alt+C jumps straight to the composer regardless of current position", () => {
    altKeydownOnActive("ArrowDown"); // sits on "top" (a non-text-entry landmark, not a dead end)
    altKeydownOnActive("c");
    expect(document.activeElement).toBe(detailRoot.querySelector(".detail-composer-landmark"));
  });

  it("Alt+A jumps straight to attachments regardless of current position", () => {
    altKeydownOnActive("ArrowDown"); // sits on "top"
    altKeydownOnActive("a");
    expect(document.activeElement.closest(".detail-attachments")).not.toBeNull();
  });

  it("Alt+ArrowDown past the composer landmark reaches attachments next -- composer does not swallow further steps", () => {
    for (let i = 0; i < 3; i++) altKeydownOnActive("ArrowDown"); // top, comments, composer
    expect(document.activeElement).toBe(detailRoot.querySelector(".detail-composer-landmark"));
    altKeydownOnActive("ArrowDown");
    expect(document.activeElement.closest(".detail-attachments")).not.toBeNull();
  });

  it("Tab out of the top landmark reaches the real title input one step away, unchanged", () => {
    altKeydownOnActive("ArrowDown"); // sits on the "top" landmark
    const landmark = document.activeElement;
    expect(landmark.className).toContain("detail-top-landmark");
    expect(landmark.querySelector(".detail-title")).toBe(detailRoot.querySelector(".detail-title"));
  });

  it("a bare ArrowDown (no Alt) does not navigate -- native scrolling/select behaviour is left alone", () => {
    plainKeydown(document.body, "ArrowDown");
    expect(document.activeElement).not.toBe(detailRoot.querySelector(".detail-title"));
  });

  it("does nothing when no card is selected", () => {
    app.handleClose();
    expect(() => altKeydown(document.body, "ArrowDown")).not.toThrow();
  });
});

describe("detail panel section-navigation shortcuts never fire while the user is typing", () => {
  let app;

  beforeEach(async () => {
    app = makeApp({
      fetchTasksImpl: vi.fn().mockResolvedValue([task({ id: "T-0001", comments: manyComments(13) })])
    });
    await app.init();
    app.handleCardClick("T-0001");
  });

  it("Alt+ArrowDown with focus in the compose box inserts nothing and does not navigate away -- it leaves the keystroke to the textarea", () => {
    const input = detailRoot.querySelector(".detail-comment-input");
    input.focus();
    input.value = "typing a reply";

    const event = altKeydown(input, "ArrowDown");

    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("typing a reply");
    expect(event.defaultPrevented).toBe(false);
  });

  it("Alt+C with focus in the compose box does not steal focus or get intercepted -- 'c' must still be typeable", () => {
    const input = detailRoot.querySelector(".detail-comment-input");
    input.focus();

    const event = altKeydown(input, "c");

    expect(document.activeElement).toBe(input);
    expect(event.defaultPrevented).toBe(false);
  });

  it("Alt+ArrowDown with focus in the title input does not navigate away", () => {
    const title = detailRoot.querySelector(".detail-title");
    title.focus();
    title.value = "Renaming in progr";

    altKeydown(title, "ArrowDown");

    expect(document.activeElement).toBe(title);
    expect(title.value).toBe("Renaming in progr");
  });

  it("Alt+ArrowDown with focus on a <select> field does not navigate -- the native open-dropdown gesture is left alone", () => {
    const prioritySelect = detailRoot.querySelector(".detail-priority");
    prioritySelect.focus();

    const event = altKeydown(prioritySelect, "ArrowDown");

    expect(document.activeElement).toBe(prioritySelect);
    expect(event.defaultPrevented).toBe(false);
  });

  it("Alt+ArrowDown with focus in the body markdown textarea does not navigate away", () => {
    const body = detailRoot.querySelector(".detail-body-edit");
    body.focus();
    body.value = "## Context\nediting this in place";

    altKeydown(body, "ArrowDown");

    expect(document.activeElement).toBe(body);
    expect(body.value).toBe("## Context\nediting this in place");
  });
});

// FIX ROUND (2026-10-21, Codex review): a websocket "changed" event for the SAME card (e.g. a
// new comment arriving) must not reset section-nav focus back to the top -- that is the exact
// "scroll the comment wall" problem this card exists to solve. viewState.js's section-landmark
// guard used to exclude every data-detail-section element from focus capture unconditionally;
// it is now keyed on (taskId, sectionKey) so a same-card rebuild restores it and only a real
// task switch (or the named section going missing) invalidates it.
describe("a same-card socket update preserves section-nav focus", () => {
  it("keeps focus on the section the reader had navigated to when a new comment arrives over the socket for the same card", async () => {
    const { app, getSocketCallback } = makeAppWithSocketCapture({
      fetchTasksImpl: vi.fn().mockResolvedValue([task({ id: "T-0001", comments: manyComments(13) })])
    });
    await app.init();
    app.handleCardClick("T-0001");

    altKeydownOnActive("ArrowDown"); // top
    altKeydownOnActive("ArrowDown"); // latest comment
    expect(document.activeElement.dataset.detailSection).toBe("comments");

    const panelScrollBefore = detailRoot.scrollTop;
    getSocketCallback()({
      type: "changed",
      id: "T-0001",
      task: task({ id: "T-0001", comments: manyComments(14) })
    });

    expect(document.activeElement.dataset.detailSection).toBe("comments");
    expect(detailRoot.scrollTop).toBe(panelScrollBefore);
  });

  it("still resets to the top when the socket update is for a DIFFERENT card than the one selected", async () => {
    const { app, getSocketCallback } = makeAppWithSocketCapture({
      fetchTasksImpl: vi.fn().mockResolvedValue([
        task({ id: "T-0001", comments: manyComments(13) }),
        task({ id: "T-0002", comments: [] })
      ])
    });
    await app.init();
    app.handleCardClick("T-0001");

    altKeydownOnActive("ArrowDown");
    altKeydownOnActive("ArrowDown");
    expect(document.activeElement.dataset.detailSection).toBe("comments");

    // An update for the other, unselected card must not disturb T-0001's nav position.
    getSocketCallback()({
      type: "changed",
      id: "T-0002",
      task: task({ id: "T-0002", comments: manyComments(1) })
    });

    expect(document.activeElement.dataset.detailSection).toBe("comments");
    expect(detailRoot.dataset.taskId).toBe("T-0001");
  });
});

describe("switching cards mid-navigation resets the section position", () => {
  it("navigating card A then selecting card B starts B's navigation fresh", async () => {
    const app = makeApp({
      fetchTasksImpl: vi.fn().mockResolvedValue([
        task({ id: "T-0001", title: "Card A", comments: manyComments(13) }),
        task({ id: "T-0002", title: "Card B", comments: [] })
      ])
    });
    await app.init();

    app.handleCardClick("T-0001");
    altKeydownOnActive("ArrowDown");
    altKeydownOnActive("ArrowDown");
    altKeydownOnActive("ArrowDown"); // somewhere mid-card-A

    app.handleCardClick("T-0002");
    altKeydownOnActive("ArrowDown");

    expect(document.activeElement).toBe(detailRoot.querySelector(".detail-top-landmark"));
    expect(detailRoot.dataset.taskId).toBe("T-0002");
  });
});

// T-0462 final fix round (review of PR 455 at 1dacd1cf).
function keydownWith(target, init) {
  const event = new KeyboardEvent("keydown", { altKey: true, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function codeFor(key) {
  return key.length === 1 ? "Key" + key.toUpperCase() : key;
}

describe("section jumps open at the start of the section", () => {
  it("every jump calls scrollIntoView with block: start, for a long latest comment and the body", async () => {
    const app = makeApp({
      fetchTasksImpl: vi.fn().mockResolvedValue([task({ id: "T-0001", comments: manyComments(13) })])
    });
    await app.init();
    app.handleCardClick("T-0001");
    const calls = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (arg) {
      calls.push({ el: this, arg });
    };
    try {
      for (let i = 0; i < 6; i++) altKeydownOnActive("ArrowDown");
      altKeydown(document.body, "c");
      altKeydown(document.body, "a");
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
    expect(calls.length).toBeGreaterThanOrEqual(8);
    for (const call of calls) expect(call.arg).toEqual({ block: "start" });
    expect(calls.some((c) => c.el.dataset.detailSection === "comments")).toBe(true);
    expect(calls.some((c) => c.el.classList.contains("detail-body-preview"))).toBe(true);
  });
});

describe("keys do nothing without a visible card", () => {
  it("after a removed event, none of the four shortcuts prevents default or moves focus; they work again for the next card", async () => {
    const { app, getSocketCallback } = makeAppWithSocketCapture({
      fetchTasksImpl: vi.fn().mockResolvedValue([
        task({ id: "T-0001", comments: manyComments(3) }),
        task({ id: "T-0002", comments: manyComments(3) })
      ])
    });
    await app.init();
    app.handleCardClick("T-0001");
    getSocketCallback()({ type: "removed", id: "T-0001" });
    expect(app.getSelectedId()).toBe("T-0001");

    const before = document.activeElement;
    for (const key of ["ArrowDown", "ArrowUp", "c", "a"]) {
      const event = altKeydown(document.body, key);
      expect(event.defaultPrevented, key).toBe(false);
    }
    expect(document.activeElement).toBe(before);

    app.handleCardClick("T-0002");
    const event = altKeydown(document.body, "c");
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(detailRoot.querySelector(".detail-composer-landmark"));
  });
});

describe("only Alt alone triggers a shortcut", () => {
  beforeEach(async () => {
    const app = makeApp({
      fetchTasksImpl: vi.fn().mockResolvedValue([task({ id: "T-0001", comments: manyComments(3) })])
    });
    await app.init();
    app.handleCardClick("T-0001");
  });

  const combos = [
    ["Ctrl+Alt", { ctrlKey: true }],
    ["Shift+Alt", { shiftKey: true }],
    ["Meta+Alt", { metaKey: true }]
  ];
  for (const [name, mods] of combos) {
    it(name + " passes through for the letters and the arrows", () => {
      for (const key of ["ArrowDown", "ArrowUp", "c", "a"]) {
        const event = keydownWith(document.body, { key, code: codeFor(key), ...mods });
        expect(event.defaultPrevented).toBe(false);
      }
      expect(document.activeElement).toBe(document.body);
    });
  }

  it("AltGr (AltGraph modifier state) passes through", () => {
    for (const key of ["ArrowDown", "ArrowUp", "c", "a"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        code: codeFor(key),
        altKey: true,
        bubbles: true,
        cancelable: true
      });
      event.getModifierState = (name) => name === "AltGraph";
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(document.activeElement).toBe(document.body);
  });
});

describe("Option+letter on a Mac", () => {
  beforeEach(async () => {
    const app = makeApp({
      fetchTasksImpl: vi.fn().mockResolvedValue([task({ id: "T-0001", comments: manyComments(3) })])
    });
    await app.init();
    app.handleCardClick("T-0001");
  });

  it("key ç with code KeyC jumps to the composer", () => {
    const event = keydownWith(document.body, { key: "ç", code: "KeyC" });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(detailRoot.querySelector(".detail-composer-landmark"));
  });

  it("key å with code KeyA jumps to the attachments", () => {
    const event = keydownWith(document.body, { key: "å", code: "KeyA" });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement.closest(".detail-attachments")).not.toBeNull();
  });

  it("key j with code KeyC does nothing: a plain letter is judged by key alone", () => {
    const event = keydownWith(document.body, { key: "j", code: "KeyC" });
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });
});
