import {
  fetchTasks,
  fetchAgents,
  patchTask,
  connectBoardSocket,
  runTask,
  cancelTask,
  createTask,
  deleteTask,
  exportBacklog,
  exportDone,
  fetchGitStatus,
  addComment,
  uploadAttachment,
  removeAttachment,
  fetchPollerStatus
} from "./api.js";
import { applyTaskEvent, buildStatusPatch, STATUSES, TASK_EVENT_TYPES } from "./board.js";
import { renderBoard, BATCH_SIZE } from "./boardView.js";
import { applyViewState, captureViewState, createRenderGate } from "./viewState.js";
import { renderDetailPanel, stepDetailSection, focusDetailSection } from "./detailPanel.js";
import { renderConsolePanel } from "./consolePanel.js";
import { renderCreateForm } from "./createForm.js";
import { renderGitStatusBar } from "./gitStatusBar.js";
import { isTextEntry } from "./viewState.js";

// T-0462: section-navigation shortcuts for the detail panel. Always Alt-modified -- a repo-wide
// search turned up no pre-existing keydown listener anywhere under src/client to collide with,
// but a bare ArrowUp/ArrowDown is still relied on for native page scrolling and for moving the
// selected option in the panel's own <select> fields (priority/status/agent/phase/complexity,
// and the nav's own jump select), and a bare letter would eat a keystroke the instant it fired
// while typing anywhere. Alt+Left/Right (browser back/forward) and Alt+D (address bar in
// Chrome) were deliberately avoided for the same reason.
const DETAIL_NAV_NEXT_KEY = "ArrowDown";
const DETAIL_NAV_PREV_KEY = "ArrowUp";
const DETAIL_NAV_COMPOSER_KEY = "c";
const DETAIL_NAV_ATTACHMENTS_KEY = "a";

// Which shortcut letter an event means. A plain a-z `key` is trusted alone, so a layout with
// another letter order never triggers the wrong shortcut. Otherwise (macOS Option makes `key` a
// special character such as "ç") the physical `code` decides.
function navLetter(event) {
  const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
  if (/^[a-z]$/.test(key)) return key;
  const match = /^Key([A-Z])$/.exec(event.code ?? "");
  return match ? match[1].toLowerCase() : "";
}

function shouldIgnoreDetailNavKey(target) {
  if (!target) return false;
  if (target.tagName === "SELECT") return true;
  return isTextEntry(target);
}

export function createApp({
  drafts = null,
  boardRoot,
  detailRoot,
  consoleRoot,
  createFormRoot,
  sidePanelRoot,
  gitStatusRoot = null,
  fetchTasksImpl = fetchTasks,
  fetchAgentsImpl = fetchAgents,
  patchTaskImpl = patchTask,
  connectSocketImpl = connectBoardSocket,
  runTaskImpl = runTask,
  cancelTaskImpl = cancelTask,
  createTaskImpl = createTask,
  deleteTaskImpl = deleteTask,
  exportBacklogImpl = exportBacklog,
  exportDoneImpl = exportDone,
  fetchGitStatusImpl = fetchGitStatus,
  addCommentImpl = addComment,
  uploadAttachmentImpl = uploadAttachment,
  removeAttachmentImpl = removeAttachment,
  fetchPollerStatusImpl = fetchPollerStatus,
  gitPollIntervalMs = 30000,
  pollerPollIntervalMs = 15000
}) {
  let tasks = [];
  let agentOptions = [];
  let selectedId = null;
  let error = null;
  let createFormOpen = false;
  let createError = null;
  const runLogs = new Map();
  const columnSort = new Map(STATUSES.map((status) => [status, "id"]));
  const columnBatch = new Map(STATUSES.map((status) => [status, BATCH_SIZE]));
  let gitStatus = null;
  let knownGitHead = null;
  // WIP gate T-F (drain mode, spec §9), FIX ROUND 1 finding (b): the poller's own `drain` map --
  // see api.js's fetchPollerStatus. `{}` (never tracking anything) until the first successful
  // poll, so a card renders no drain badge/info before that resolves rather than throwing on an
  // undefined lookup.
  let drainByCardId = {};

  // Every subtree render() rebuilds. Focus, caret, uncommitted text, scroll offsets
  // and open <details> live only in the DOM, so they are captured before the rebuild
  // and re-applied after -- see viewState.js for why this is centralised here rather
  // than patched per panel.
  const renderRoots = [boardRoot, detailRoot, consoleRoot, createFormRoot, gitStatusRoot].filter(
    Boolean
  );

  function render() {
    const snapshots = renderRoots.map((root) => [root, captureViewState(root)]);
    renderAll();
    for (const [root, snapshot] of snapshots) applyViewState(root, snapshot);
  }

  function renderAll() {
    renderBoard(boardRoot, tasks, {
      onDrop: handleDrop,
      onCardClick: handleCardClick,
      onRun: handleRun,
      onCancel: handleCancel,
      onExportBacklog: handleExportBacklog,
      onExportDone: handleExportDone,
      error,
      columnSort,
      onSortChange: handleSortChange,
      columnBatch,
      onShowMore: handleShowMore,
      drain: drainByCardId
    });
    const selected = selectedId !== null ? (tasks.find((task) => task.id === selectedId) ?? null) : null;
    if (sidePanelRoot) {
      sidePanelRoot.hidden = selected === null;
    }
    if (detailRoot) {
      renderDetailPanel(detailRoot, selected, {
        drafts,
        onSave: handleSave,
        onClose: handleClose,
        onDelete: handleDelete,
        onAddComment: handleAddComment,
        onUploadAttachment: handleUploadAttachment,
        onRemoveAttachment: handleRemoveAttachment,
        agentOptions,
        allTasks: tasks.map((task) => ({ id: task.id, title: task.title })),
        drainState: selected ? (drainByCardId[selected.id] ?? null) : null
      });
    }
    if (consoleRoot) {
      renderConsolePanel(consoleRoot, {
        taskId: selected ? selectedId : null,
        entries: selected ? (runLogs.get(selectedId) ?? []) : []
      });
    }
    if (createFormRoot) {
      renderCreateForm(createFormRoot, {
        visible: createFormOpen,
        agentOptions,
        availableTasks: tasks.map((task) => ({ id: task.id, title: task.title })),
        onCreate: handleCreateSubmit,
        onCancel: handleCancelCreate,
        error: createError
      });
    }
    if (gitStatusRoot) {
      renderGitStatusBar(gitStatusRoot, gitStatus);
    }
  }

  // Model-driven updates (websocket events, the git poll) go through the gate: while
  // the user is mid-gesture -- pointer held down, a <select> popup open, a field
  // focused -- the render is deferred and coalesced, then flushed when they are done.
  // User-initiated updates call render() directly and are never deferred.
  const renderGate = createRenderGate({ render, roots: renderRoots });

  async function applyPatch(taskId, patch) {
    const current = tasks.find((task) => task.id === taskId);
    const base = current && drafts?.expected(current, patch);
    let updated;
    if (base) {
      if (drafts.pending.has(taskId)) throw new Error("Already saving this text. Try again shortly.");
      drafts.pending.add(taskId);
      try {
        updated = await patchTaskImpl(taskId, patch, base);
        drafts.acknowledge(updated, patch, base);
      } finally {
        drafts.pending.delete(taskId);
      }
    } else {
      updated = await patchTaskImpl(taskId, patch);
    }
    tasks = tasks.map((task) => (task.id === updated.id ? updated : task));
    error = null;
    render();
  }

  // A card in `review` or `blocked` moving to `in-progress` (dragged there, or via the
  // detail panel's status dropdown) means "continue and fix this", not "relabel it" --
  // route it through the same /run call the Run/Re-run button uses (Feature B, extended
  // to blocked cards: gitOps.addWorktree reuses the existing branch instead of wiping it)
  // rather than a plain PATCH.
  function isRerunTrigger(taskId, patch) {
    if (patch.status !== "in-progress") return false;
    const current = tasks.find((task) => task.id === taskId);
    return Boolean(current && (current.status === "review" || current.status === "blocked"));
  }

  async function handleDrop(taskId, newStatus) {
    if (isRerunTrigger(taskId, { status: newStatus })) {
      return handleRun(taskId);
    }
    try {
      await applyPatch(taskId, buildStatusPatch(newStatus));
    } catch (err) {
      error = err.message;
      render();
    }
  }

  function handleSortChange(status, sortKey) {
    columnSort.set(status, sortKey);
    render();
  }

  function handleShowMore(status) {
    columnBatch.set(status, (columnBatch.get(status) ?? BATCH_SIZE) + BATCH_SIZE);
    render();
  }

  function handleCardClick(taskId) {
    selectedId = taskId;
    render();
  }

  function handleClose() {
    selectedId = null;
    render();
  }

  // Never fires while the user is typing (text entry/contenteditable) or has focus on a
  // <select> -- see the module-level comment above for why. Stateless: "current section" is
  // read from document.activeElement by stepDetailSection/focusDetailSection themselves, so
  // switching to a different selectedId naturally starts the next card's navigation fresh.
  function handleDetailNavKeydown(event) {
    if (selectedId === null || !detailRoot) return;
    // The selected card may have been removed on the server: no panel is shown, so no keys.
    if (!tasks.some((task) => task.id === selectedId)) return;
    // Alt alone. Ctrl/Shift/Meta+Alt and AltGr (typing characters) pass through untouched.
    if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
    if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) return;
    if (shouldIgnoreDetailNavKey(event.target)) return;

    const key = event.key;
    const letter = navLetter(event);
    if (key === DETAIL_NAV_NEXT_KEY) {
      event.preventDefault();
      stepDetailSection(detailRoot, 1);
    } else if (key === DETAIL_NAV_PREV_KEY) {
      event.preventDefault();
      stepDetailSection(detailRoot, -1);
    } else if (letter === DETAIL_NAV_COMPOSER_KEY) {
      event.preventDefault();
      focusDetailSection(detailRoot, "composer");
    } else if (letter === DETAIL_NAV_ATTACHMENTS_KEY) {
      event.preventDefault();
      focusDetailSection(detailRoot, "attachments");
    }
  }

  async function handleSave(taskId, patch) {
    if (isRerunTrigger(taskId, patch)) {
      return handleRun(taskId);
    }
    try {
      await applyPatch(taskId, patch);
    } catch (err) {
      error = err.message;
      render();
    }
  }

  async function handleRun(taskId) {
    try {
      await runTaskImpl(taskId);
      error = null;
    } catch (err) {
      error = err.message;
    }
    render();
  }

  function handleExportBacklog() {
    exportBacklogImpl();
  }

  function handleExportDone() {
    exportDoneImpl();
  }

  function handleToggleCreateForm() {
    createFormOpen = !createFormOpen;
    createError = null;
    render();
  }

  function handleCancelCreate() {
    createFormOpen = false;
    createError = null;
    render();
  }

  async function handleCreateSubmit(payload) {
    try {
      const created = await createTaskImpl(payload);
      // Upsert by id rather than blindly appending: the server's WS broadcast for this
      // same create can reach handleSocketMessage before this POST promise resolves,
      // and applyTaskEvent will have already inserted it -- appending unconditionally
      // here would produce a second, duplicate card until the next full refresh.
      tasks = applyTaskEvent(tasks, { type: "added", id: created.id, task: created });
      createFormOpen = false;
      createError = null;
      error = null;
    } catch (err) {
      createError = err.message;
      error = err.message;
    }
    render();
  }

  async function handleDelete(taskId) {
    try {
      await deleteTaskImpl(taskId);
      tasks = tasks.filter((task) => task.id !== taskId);
      if (selectedId === taskId) {
        selectedId = null;
      }
      error = null;
    } catch (err) {
      error = err.message;
    }
    render();
  }

  async function handleCancel(taskId) {
    try {
      const updated = await cancelTaskImpl(taskId);
      tasks = tasks.map((task) => (task.id === updated.id ? updated : task));
      error = null;
    } catch (err) {
      error = err.message;
    }
    render();
  }

  async function handleAddComment(taskId, text) {
    try {
      const updated = await addCommentImpl(taskId, text);
      tasks = tasks.map((task) => (task.id === updated.id ? updated : task));
      error = null;
    } catch (err) {
      error = err.message;
    }
    render();
  }

  async function handleUploadAttachment(taskId, file, uploadedBy) {
    try {
      const updated = await uploadAttachmentImpl(taskId, file, uploadedBy);
      tasks = tasks.map((task) => (task.id === updated.id ? updated : task));
      error = null;
    } catch (err) {
      error = err.message;
    }
    render();
  }

  async function handleRemoveAttachment(taskId, filename) {
    try {
      const updated = await removeAttachmentImpl(taskId, filename);
      tasks = tasks.map((task) => (task.id === updated.id ? updated : task));
      error = null;
    } catch (err) {
      error = err.message;
    }
    render();
  }

  function handleRunEvent(event) {
    const existing = runLogs.get(event.id) ?? [];
    runLogs.set(event.id, [...existing, { phase: event.phase, event: event.event }]);
    // The console only ever shows the SELECTED card (see renderAll), so an event for
    // any other card would rebuild the whole app to produce an identical screen. With
    // several cards running that was the dominant source of renders, and every one of
    // them was a chance to swallow a click or close a dropdown.
    if (event.id !== selectedId) return;
    renderGate.request();
  }

  function handleSocketMessage(event) {
    if (event.type === "run-event") {
      handleRunEvent(event);
      return;
    }
    if (!TASK_EVENT_TYPES.has(event.type)) {
      // Unrecognized message types (e.g. a run's phase notices) carry no
      // `task` payload -- applying them here would clobber a real task with
      // `undefined`. Ignore anything that isn't a known task mutation.
      return;
    }
    tasks = applyTaskEvent(tasks, event);
    renderGate.request();
  }

  async function pollGitStatus() {
    if (!fetchGitStatusImpl) return;
    try {
      const info = await fetchGitStatusImpl();
      const updated = knownGitHead !== null && info.head !== knownGitHead;
      const next = { ...info, updated, onReload: () => window.location.reload() };
      // Without this the board tore itself down every 30s on a completely idle
      // instance -- which is why the sort dropdown misbehaved even with nothing
      // running. `onReload` is a fresh closure each poll, so compare the data only.
      if (gitStatusUnchanged(gitStatus, next)) return;
      gitStatus = next;
      renderGate.request();
    } catch {
      // Non-fatal: git status is informational; don't surface fetch errors on the board.
    }
  }

  // WIP gate T-F (drain mode, spec §9), FIX ROUND 1 finding (b): "the view refreshes as drain
  // state changes -- when a card enters drain, when its reconsideration time moves, and when it
  // reaches the terminal hold -- rather than only at page load." Same shape as pollGitStatus
  // above: poll on an interval, re-render only when the data actually moved.
  async function pollPollerStatus() {
    if (!fetchPollerStatusImpl) return;
    try {
      const status = await fetchPollerStatusImpl();
      const next = status?.drain ?? {};
      if (JSON.stringify(next) === JSON.stringify(drainByCardId)) return;
      drainByCardId = next;
      renderGate.request();
    } catch {
      // Non-fatal: drain state is informational; don't surface fetch errors on the board.
    }
  }

  function gitStatusUnchanged(previous, next) {
    if (!previous) return false;
    return (
      previous.head === next.head &&
      previous.branch === next.branch &&
      previous.updated === next.updated &&
      previous.dirty === next.dirty &&
      previous.ahead === next.ahead &&
      previous.behind === next.behind
    );
  }

  async function init() {
    const [fetchedTasks, fetchedAgents] = await Promise.all([
      fetchTasksImpl(),
      fetchAgentsImpl().catch(() => [])
    ]);
    tasks = fetchedTasks;
    agentOptions = fetchedAgents;
    render();
    renderGate.attach();
    document.addEventListener("keydown", handleDetailNavKeydown);
    connectSocketImpl(handleSocketMessage);

    if (fetchGitStatusImpl) {
      const info = await fetchGitStatusImpl().catch(() => null);
      if (info) {
        knownGitHead = info.head;
        gitStatus = { ...info, updated: false, onReload: () => window.location.reload() };
        render();
        if (gitPollIntervalMs > 0) {
          setInterval(pollGitStatus, gitPollIntervalMs);
        }
      }
    }

    if (fetchPollerStatusImpl) {
      await pollPollerStatus();
      if (pollerPollIntervalMs > 0) {
        setInterval(pollPollerStatus, pollerPollIntervalMs);
      }
    }
  }

  return {
    init,
    render,
    handleDrop,
    handleCardClick,
    handleClose,
    handleSave,
    handleRun,
    handleCancel,
    handleDelete,
    handleAddComment,
    handleUploadAttachment,
    handleRemoveAttachment,
    handleSortChange,
    handleShowMore,
    handleToggleCreateForm,
    handleCancelCreate,
    handleCreateSubmit,
    handleSocketMessage,
    handleDetailNavKeydown,
    handleExportBacklog,
    handleExportDone,
    pollGitStatus,
    pollPollerStatus,
    getTasks: () => tasks,
    getSelectedId: () => selectedId,
    getError: () => error
  };
}
