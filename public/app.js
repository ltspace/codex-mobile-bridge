import { api, errorInfo } from "./modules/api.js";
import { elements } from "./modules/elements.js";
import {
  dateOf,
  entriesFromTurns,
  eventThreadId,
  eventTurnId,
  latestTurnId,
  statusType,
  textFrom,
  threadData,
  threadObject,
  titleOf,
  turnErrorEntry,
} from "./modules/formatters.js";
import { createMessageView } from "./modules/messages.js";
import { EventStreamController } from "./modules/event-stream.js";
import { state } from "./modules/state.js";
import { hasStoredLanguage, language, setLanguage, t, toggleLanguage, translateDocument } from "./modules/i18n.js";
import { createPwaController } from "./modules/pwa.js";

translateDocument(document);

const THEME_STORAGE_KEY = "codexBridge.theme";
const MODEL_STORAGE_KEY = "codexBridge.model";
const EFFORT_STORAGE_KEY = "codexBridge.effort";

function syncThemeButton() {
  const isLight = document.documentElement.dataset.theme === "light";
  const label = t(isLight ? "theme.useDark" : "theme.useLight");
  for (const button of [elements.themeButton, elements.drawerThemeButton]) {
    button.title = label;
    button.setAttribute("aria-label", label);
  }
  elements.drawerThemeText.textContent = label;
}

function setTheme(theme, { persist = true } = {}) {
  const next = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next === "light" ? "#ffffff" : "#0b0d12");
  document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.setAttribute("content", next === "light" ? "default" : "black-translucent");
  if (persist) {
    try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch {}
  }
  syncThemeButton();
}

function toggleTheme() {
  setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
}

setTheme(document.documentElement.dataset.theme, { persist: false });

const THREAD_PAGE_SIZE = 30;
const TURN_PAGE_SIZE = 10;
const compactActionLayout = matchMedia("(max-width: 520px)");
let recentWorkspaces = [];
let activeWorkspaceIndex = -1;
let archivingThreadId = null;

const { emptyState, isNearBottom, renderMessages, renderEntryBody, scrollToBottom, updateScrollControls, scrollToPreviousQuestion } = createMessageView({
  elements,
  state,
  toast,
  onLoadOlder: () => loadOlderTurns(),
  onLoadDetail: (entry) => loadItemDetail(entry),
  onCancelQueued: (entry) => cancelQueuedMessage(entry),
});

const pendingStreamRenders = new Map();
let streamRenderFrame = null;

function scheduleStreamRender(body, entry) {
  pendingStreamRenders.set(body, entry);
  if (streamRenderFrame != null) return;
  streamRenderFrame = requestAnimationFrame(() => {
    streamRenderFrame = null;
    for (const [target, pendingEntry] of pendingStreamRenders) {
      if (target.isConnected) renderEntryBody(target, pendingEntry);
    }
    pendingStreamRenders.clear();
    updateScrollControls();
  });
}

function isThreadActive(thread) {
  return Boolean(state.activeTurns[thread?.id]) || statusType(thread) === "active";
}

function setConnection(connection, ready = state.ready) {
  state.connection = connection;
  state.ready = ready;
  elements.connectionButton.className = `connection-pill ${connection}`;
  elements.connectionText.textContent = connection === "online"
    ? t("connection.online")
    : connection === "degraded"
      ? t("connection.degraded")
      : connection === "offline"
        ? t("connection.offline")
        : t("connection.connecting");
  updateComposer();
}

function syncSnapshot(snapshot) {
  if (!snapshot) return;
  const previousInstanceId = state.snapshot?.eventStream?.instanceId;
  if (!hasStoredLanguage() && snapshot.uiLanguage && snapshot.uiLanguage !== language()) {
    setLanguage(snapshot.uiLanguage, { persist: false, notify: false });
  }
  state.snapshot = snapshot;
  state.ready = Boolean(snapshot.ready);
  state.activeTurns = snapshot.activeTurns || {};
  state.queuedByThread = snapshot.drafts?.queuedByThread || {};
  elements.bridgeVersion.textContent = snapshot.version ? `v${snapshot.version}` : t("app.subtitle");
  syncSelectedActivity();
  renderThreads();
  updateComposer();
  const resume = snapshot.eventStream?.resume;
  if (previousInstanceId && snapshot.eventStream?.instanceId && previousInstanceId !== snapshot.eventStream.instanceId) void loadModels();
  if (state.selected && (resume?.gap || (previousInstanceId && previousInstanceId !== snapshot.eventStream?.instanceId))) {
    void syncSelectedThread();
  }
}

function syncSelectedActivity() {
  const selectedId = state.selected?.id;
  const turnId = selectedId ? state.activeTurns[selectedId] || null : null;
  state.activeTurnId = turnId;
  state.busy = Boolean(turnId) || isThreadActive(state.selected);
  updateTurnState();
}

function queueEntry(item) {
  return {
    id: `queue:${item.id}`,
    queueId: item.id,
    turnId: null,
    role: "user",
    text: item.text,
    type: t("message.queued"),
    reason: item.reason || "manual",
    position: Number(item.position || 1),
    pending: false,
  };
}

function setSelectedQueue(result) {
  if (!state.selected) return;
  state.queuedMessages = (result?.data || []).map(queueEntry);
  state.queuedByThread[state.selected.id] = state.queuedMessages.length;
  state.externalWriter = Boolean(result?.blockedByExternalWriter);
  updateTurnState();
}

function upsertSelectedQueue(item) {
  if (!item?.id || state.selected?.id !== item.threadId) return;
  const entry = queueEntry(item);
  const index = state.queuedMessages.findIndex((queued) => queued.queueId === item.id);
  if (index >= 0) state.queuedMessages[index] = entry;
  else state.queuedMessages.push(entry);
  state.externalWriter ||= item.reason === "thread_in_use";
}

function updateTurnState(kind = null, label = null) {
  const active = kind || (state.busy ? "running" : state.externalWriter ? "waiting" : "idle");
  const text = label || (state.busy
    ? (state.activeTurnId ? t("turn.running") : t("turn.runningElsewhere"))
    : state.externalWriter ? t("turn.waitingOtherClient") : t("turn.idle"));
  elements.turnState.className = `turn-state ${active}`;
  elements.turnState.querySelector("b").textContent = text;
  updateComposer();
}

function showBanner(message, { error = true, retry = null } = {}) {
  elements.banner.className = `banner${error ? " error" : ""}`;
  elements.bannerText.textContent = message;
  state.retryAction = retry;
  elements.bannerRetry.classList.toggle("hidden", typeof retry !== "function");
}

function hideBanner() {
  elements.banner.classList.add("hidden");
  state.retryAction = null;
}

let toastTimer;
function toast(message) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.remove("hidden");
  toastTimer = setTimeout(() => elements.toast.classList.add("hidden"), 1800);
}

function modelValue(model) {
  return typeof model?.model === "string" && model.model ? model.model : model?.id || "";
}

function modelByValue(value) {
  return state.models.find((model) => modelValue(model) === value || model.id === value) || null;
}

function defaultModel() {
  return state.models.find((model) => model.isDefault) || state.models[0] || null;
}

function effortOptions(model) {
  return (model?.supportedReasoningEfforts || [])
    .map((option) => ({ value: option.reasoningEffort, description: option.description || "" }))
    .filter((option) => typeof option.value === "string" && option.value);
}

function effortLabel(value) {
  const key = `effort.${value}`;
  const translated = t(key);
  return translated === key ? value : translated;
}

function fillSelect(select, options, value, emptyLabel) {
  select.replaceChildren(...(options.length ? options : [{ value: "", label: emptyLabel }]).map((item) => {
    const option = document.createElement("option");
    option.value = item.value;
    option.textContent = item.label;
    if (item.description) option.title = item.description;
    return option;
  }));
  if (options.some((item) => item.value === value)) select.value = value;
}

function selectedModelSettings() {
  return {
    model: state.selected?.model || elements.modelSelect.value || null,
    effort: state.selected?.reasoningEffort || elements.effortSelect.value || null,
  };
}

function renderModelControls() {
  const selectedValue = state.selected?.model || modelValue(defaultModel());
  const catalogOptions = state.models.map((model) => ({
    value: modelValue(model),
    label: model.displayName || modelValue(model),
    description: model.description || "",
  }));
  if (selectedValue && !catalogOptions.some((option) => option.value === selectedValue)) {
    catalogOptions.push({ value: selectedValue, label: selectedValue, description: "" });
  }
  fillSelect(elements.modelSelect, catalogOptions, selectedValue, t(state.modelsLoading ? "model.loading" : "model.unavailable"));
  const model = modelByValue(elements.modelSelect.value);
  const selectedEffort = state.selected?.reasoningEffort || model?.defaultReasoningEffort || "";
  const efforts = effortOptions(model).map((option) => ({ ...option, label: effortLabel(option.value) }));
  if (selectedEffort && !efforts.some((option) => option.value === selectedEffort)) {
    efforts.push({ value: selectedEffort, label: effortLabel(selectedEffort), description: "" });
  }
  fillSelect(elements.effortSelect, efforts, selectedEffort, t(state.modelsLoading ? "model.loading" : "model.unavailable"));
  const disabled = !state.selected || state.modelsLoading || !state.models.length || state.settingsSaving;
  elements.modelSelect.disabled = disabled;
  elements.effortSelect.disabled = disabled || !efforts.length;
  elements.modelSettingsButton.disabled = !state.selected;
  const modelLabel = catalogOptions.find((option) => option.value === elements.modelSelect.value)?.label || t("model.settings");
  const effort = elements.effortSelect.value ? effortLabel(elements.effortSelect.value) : "";
  const summary = effort ? `${modelLabel} · ${effort}` : modelLabel;
  elements.modelSettingsSummary.textContent = summary;
  elements.modelSettingsButton.title = `${t("model.settings")}: ${summary}`;
  elements.modelSettingsButton.setAttribute("aria-label", `${t("model.settings")}: ${summary}`);
}

function renderNewModelControls({ preserve = true } = {}) {
  const storedModel = localStorage.getItem(MODEL_STORAGE_KEY);
  const currentModel = preserve ? elements.newModelSelect.value : "";
  const preferredModel = currentModel || storedModel || state.selected?.model || modelValue(defaultModel());
  const models = state.models.map((model) => ({ value: modelValue(model), label: model.displayName || modelValue(model), description: model.description || "" }));
  fillSelect(elements.newModelSelect, models, preferredModel, t(state.modelsLoading ? "model.loading" : "model.unavailable"));
  const model = modelByValue(elements.newModelSelect.value);
  const currentEffort = preserve ? elements.newEffortSelect.value : "";
  const preferredEffort = currentEffort || localStorage.getItem(EFFORT_STORAGE_KEY) || model?.defaultReasoningEffort || "";
  const efforts = effortOptions(model).map((option) => ({ ...option, label: effortLabel(option.value) }));
  fillSelect(elements.newEffortSelect, efforts, preferredEffort, t(state.modelsLoading ? "model.loading" : "model.unavailable"));
  elements.newModelSelect.disabled = state.modelsLoading || !models.length;
  elements.newEffortSelect.disabled = elements.newModelSelect.disabled || !efforts.length;
}

async function loadModels() {
  if (state.modelsLoading) return;
  state.modelsLoading = true;
  renderModelControls();
  renderNewModelControls();
  try {
    const result = await api("/api/models");
    state.models = (result.data || []).filter((model) => modelValue(model));
  } catch (error) {
    const info = errorInfo(error);
    showBanner(info.message, { retry: info.retryable ? loadModels : null });
  } finally {
    state.modelsLoading = false;
    renderModelControls();
    renderNewModelControls();
  }
}

function updateSelectedSettings(threadId, model, effort) {
  const changes = {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
  };
  for (const list of threadLists()) {
    list.threads = list.threads.map((thread) => thread.id === threadId ? { ...thread, ...changes } : thread);
  }
  if (state.selected?.id === threadId) state.selected = { ...state.selected, ...changes };
}

async function saveModelSettings(model, effort, previous) {
  if (!state.selected || state.settingsSaving) return;
  const threadId = state.selected.id;
  state.settingsSaving = true;
  updateSelectedSettings(threadId, model, effort);
  renderModelControls();
  updateComposer();
  try {
    const result = await api(`/api/threads/${encodeURIComponent(threadId)}/settings`, {
      method: "PATCH",
      body: JSON.stringify({ model, effort }),
    });
    updateSelectedSettings(threadId, result.model || model, result.reasoningEffort || effort);
    localStorage.setItem(MODEL_STORAGE_KEY, result.model || model);
    localStorage.setItem(EFFORT_STORAGE_KEY, result.reasoningEffort || effort);
    toast(t("model.saved"));
  } catch (error) {
    updateSelectedSettings(threadId, previous.model, previous.effort);
    showBanner(errorInfo(error).message);
  } finally {
    state.settingsSaving = false;
    renderModelControls();
    updateComposer();
  }
}

function changeSelectedModel() {
  if (!state.selected) return;
  const previous = { model: state.selected.model || null, effort: state.selected.reasoningEffort || null };
  const model = modelByValue(elements.modelSelect.value);
  const efforts = effortOptions(model);
  const effort = efforts.some((option) => option.value === previous.effort)
    ? previous.effort
    : model?.defaultReasoningEffort || efforts[0]?.value || null;
  void saveModelSettings(modelValue(model), effort, previous);
}

function changeSelectedEffort() {
  if (!state.selected) return;
  const previous = { model: state.selected.model || null, effort: state.selected.reasoningEffort || null };
  void saveModelSettings(elements.modelSelect.value, elements.effortSelect.value, previous);
}

function openModelSettings() {
  if (elements.modelSettingsButton.disabled) return;
  elements.modelSettingsModal.classList.remove("hidden");
  elements.modelSettingsButton.setAttribute("aria-expanded", "true");
  if (!state.models.length) void loadModels();
  if (elements.modelSelect.disabled) elements.closeModelSettings.focus();
  else elements.modelSelect.focus();
}

function closeModelSettings({ restoreFocus = false } = {}) {
  const wasOpen = !elements.modelSettingsModal.classList.contains("hidden");
  elements.modelSettingsModal.classList.add("hidden");
  elements.modelSettingsButton.setAttribute("aria-expanded", "false");
  if (restoreFocus && wasOpen) elements.modelSettingsButton.focus();
}

const pwaController = createPwaController();

function openDrawer() {
  closeActionDrawer();
  document.body.classList.add("drawer-open");
  elements.drawerBackdrop.classList.remove("hidden");
  elements.menuButton.setAttribute("aria-expanded", "true");
}

function openActionDrawer() {
  updateArchiveActions();
  closeDrawer();
  document.body.classList.add("action-drawer-open");
  elements.actionDrawer.inert = false;
  elements.actionDrawer.setAttribute("aria-hidden", "false");
  elements.actionDrawerBackdrop.classList.remove("hidden");
  elements.actionMenuButton.setAttribute("aria-expanded", "true");
}

function closeActionDrawer({ restoreFocus = false } = {}) {
  const wasOpen = document.body.classList.contains("action-drawer-open");
  document.body.classList.remove("action-drawer-open");
  elements.actionDrawer.inert = true;
  elements.actionDrawer.setAttribute("aria-hidden", "true");
  elements.actionDrawerBackdrop.classList.add("hidden");
  elements.actionMenuButton.setAttribute("aria-expanded", "false");
  if (restoreFocus && wasOpen) elements.actionMenuButton.focus();
}

function closeDrawer() {
  document.body.classList.remove("drawer-open");
  elements.drawerBackdrop.classList.add("hidden");
  elements.menuButton.setAttribute("aria-expanded", "false");
}

function threadLists() {
  return state.unfilteredThreadList ? [state, state.unfilteredThreadList] : [state];
}

function removeThreadFromLists(threadId) {
  for (const list of threadLists()) {
    list.threads = list.threads.filter((thread) => thread.id !== threadId);
    list.pinnedThreadIds = list.pinnedThreadIds.filter((id) => id !== threadId);
  }
}

function threadListPosition() {
  const list = elements.threadList;
  const scrollTop = list.scrollTop;
  if (scrollTop <= 0) return { scrollTop };
  const top = list.getBoundingClientRect().top;
  const row = [...list.querySelectorAll(".thread-item")].find((button) => button.getBoundingClientRect().bottom > top);
  return { scrollTop, threadId: row?.dataset.threadId, offset: row ? row.getBoundingClientRect().top - top : 0 };
}

function renderThreads(position = null) {
  const list = elements.threadList;
  const previousTop = position?.scrollTop ?? list.scrollTop;
  elements.threadCount.textContent = t("threads.count", { count: state.threads.length });
  const threadButton = (thread) => {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.threadId = thread.id;
    button.className = `thread-item${state.selected?.id === thread.id ? " active" : ""}`;
    const line = document.createElement("span");
    line.className = "thread-line";
    const title = document.createElement("span");
    title.className = "thread-title";
    title.textContent = titleOf(thread);
    line.append(title);
    if (isThreadActive(thread)) {
      const activity = document.createElement("span");
      activity.className = "thread-activity";
      activity.title = t("threads.running");
      line.append(activity);
    }
    const meta = document.createElement("span");
    meta.className = "thread-meta";
    meta.textContent = dateOf(thread) || t("threads.unknownTime");
    const cwd = document.createElement("span");
    cwd.className = "thread-meta thread-cwd";
    cwd.textContent = thread.cwd || t("threads.noCwd");
    button.append(line, meta, cwd);
    button.addEventListener("click", () => {
      if (state.selected?.id === thread.id) closeDrawer();
      else void selectThread(thread);
    });
    return button;
  };
  const pinnedIds = new Set(state.pinnedThreadIds);
  const pinned = state.threads.filter((thread) => pinnedIds.has(thread.id));
  const recent = state.threads.filter((thread) => !pinnedIds.has(thread.id));
  const nodes = [];
  if (pinned.length) {
    for (const [label, threads] of [["threads.pinned", pinned], ["threads.recent", recent]]) {
      if (!threads.length) continue;
      const group = document.createElement("section");
      group.className = "thread-group";
      group.setAttribute("aria-label", t(label));
      const heading = document.createElement("h2");
      heading.className = "thread-group-heading";
      heading.textContent = t(label);
      group.append(heading, ...threads.map(threadButton));
      nodes.push(group);
    }
  } else {
    nodes.push(...recent.map(threadButton));
  }
  if (!nodes.length) {
    const empty = document.createElement("div");
    empty.className = "list-state";
    empty.textContent = t(state.threadsLoading ? "threads.loading" : state.threadsSearch
      ? "threads.noMatches" : state.threadClient === "openclaw" ? "threads.noneOpenClaw" : "threads.none");
    nodes.push(empty);
  }
  list.replaceChildren(...nodes);
  elements.loadMoreThreads.classList.toggle("hidden", !state.threadsCursor);
  elements.loadMoreThreads.disabled = state.threadsLoading;
  elements.loadMoreThreads.textContent = state.threadsLoading ? t("actions.loading") : t("actions.loadMore");
  const anchor = position?.threadId && [...list.querySelectorAll(".thread-item")]
    .find((button) => button.dataset.threadId === position.threadId);
  list.scrollTop = anchor
    ? list.scrollTop + anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - position.offset
    : previousTop;
}

async function loadThreads({ append = false, preserveSelection = true, refresh = false, preserveLoaded = false } = {}) {
  const search = elements.threadSearch.value.trim();
  const previousSearch = state.threadsSearch;
  if (append && (state.threadsLoading || search !== previousSearch || !state.threadsCursor)) return;
  if (preserveLoaded && state.threadsLoading && search === previousSearch) return;
  const threadClient = state.threadClient;
  const requestVersion = ++state.threadsRequestVersion;
  if (search !== previousSearch) {
    state.threadsSearch = search;
    if (!previousSearch && state.threads.length) {
      state.unfilteredThreadList = {
        threads: state.threads,
        pinnedThreadIds: state.pinnedThreadIds,
        cursor: state.threadsCursor,
        position: threadListPosition(),
      };
    }
    const saved = state.unfilteredThreadList;
    if (!search && saved) {
      state.unfilteredThreadList = null;
      state.threads = saved.threads;
      state.pinnedThreadIds = saved.pinnedThreadIds;
      state.threadsCursor = saved.cursor;
      state.threadsLoading = false;
      hideBanner();
      renderThreads(saved.position);
      if (!refresh && preserveSelection) return;
      preserveLoaded = true;
    } else {
      state.threads = [];
      state.pinnedThreadIds = [];
      state.threadsCursor = null;
      preserveLoaded = false;
    }
  }
  const keepPages = preserveLoaded && state.threads.length > 0;
  state.threadsLoading = true;
  renderThreads();
  try {
    const query = new URLSearchParams({ limit: String(THREAD_PAGE_SIZE), client: threadClient });
    if (search) query.set("search", search);
    if (refresh) query.set("refresh", "1");
    const pinnedQuery = new URLSearchParams(query);
    if (append && state.threadsCursor) query.set("cursor", state.threadsCursor);
    const [result, pinnedResult] = await Promise.all([
      api(`/api/threads?${query}`),
      append ? null : api(`/api/pinned-threads?${pinnedQuery}`).catch((error) => {
        // Static files may update before an older running bridge is restarted.
        if (error.status === 404) return { data: [] };
        throw error;
      }),
    ]);
    if (requestVersion !== state.threadsRequestVersion || threadClient !== state.threadClient) return;
    const incoming = threadData(result);
    const pinned = append ? [] : threadData(pinnedResult);
    const merged = new Map([...(append ? state.threads : pinned), ...incoming].map((thread) => [thread.id, thread]));
    if (keepPages && !append) {
      const oldPins = new Set(state.pinnedThreadIds);
      let oldUnpinned = 0;
      let retainedExtra = false;
      for (const thread of state.threads) {
        if (oldPins.has(thread.id)) continue;
        oldUnpinned += 1;
        if (!merged.has(thread.id)) {
          merged.set(thread.id, thread);
          retainedExtra = true;
        }
      }
      if (!retainedExtra || (!state.threadsCursor && oldUnpinned <= THREAD_PAGE_SIZE)) {
        state.threadsCursor = result.nextCursor || null;
      }
    } else state.threadsCursor = result.nextCursor || null;
    if (!append) state.pinnedThreadIds = pinned.map((thread) => thread.id);
    state.threads = [...merged.values()];
    hideBanner();
    if (!preserveSelection || !state.selected) {
      if (state.threads[0]) await selectThread(state.threads[0]);
    } else {
      const fresh = state.threads.find((thread) => thread.id === state.selected.id);
      if (fresh) state.selected = { ...state.selected, ...fresh };
    }
  } catch (error) {
    if (requestVersion !== state.threadsRequestVersion || threadClient !== state.threadClient) return;
    const info = errorInfo(error);
    showBanner(info.message, { retry: info.retryable ? () => loadThreads({ append, refresh }) : null });
  } finally {
    if (requestVersion === state.threadsRequestVersion) {
      state.threadsLoading = false;
      renderThreads(keepPages ? threadListPosition() : null);
    }
  }
}

function renderThreadClientSwitch() {
  const isCodex = state.threadClient === "codex";
  elements.codexThreadFilter.classList.toggle("active", isCodex);
  elements.codexThreadFilter.setAttribute("aria-pressed", String(isCodex));
  elements.openclawThreadFilter.classList.toggle("active", !isCodex);
  elements.openclawThreadFilter.setAttribute("aria-pressed", String(!isCodex));
}

function switchThreadClient(client, { reload = true } = {}) {
  if (!["codex", "openclaw"].includes(client) || state.threadClient === client) return;
  state.threadClient = client;
  clearTimeout(state.searchTimer);
  state.threadsRequestVersion += 1;
  state.threadsLoading = false;
  state.threadsSearch = "";
  state.unfilteredThreadList = null;
  state.threads = [];
  state.pinnedThreadIds = [];
  state.threadsCursor = null;
  clearSelectedThread();
  renderThreadClientSwitch();
  renderThreads();
  if (reload) void loadThreads({ preserveSelection: false });
}

async function selectThread(summary, { isNew = false, silent = false } = {}) {
  const version = ++state.selectionVersion;
  state.selected = summary;
  state.historyItems = [];
  state.queuedMessages = [];
  state.externalWriter = false;
  state.historyLoading = false;
  state.historyCursor = null;
  state.latestTurnId = null;
  state.streaming.clear();
  renderModelControls();
  syncSelectedActivity();
  renderThreads();
  renderRequests();
  closeDrawer();
  elements.chatTitle.textContent = titleOf(summary);
  elements.chatMeta.textContent = summary.cwd || t("threads.noCwd");
  elements.messageInput.value = localStorage.getItem(draftKey(summary.id)) || "";
  resizeComposer();
  if (isNew) {
    renderMessages();
    elements.messageInput.focus();
    updateComposer();
    return;
  }
  if (!silent) {
    elements.messages.replaceChildren(emptyState(t("threads.reading"), t("threads.recentTurns"), "⋯"));
    updateScrollControls();
  }
  try {
    const [turnsResult, threadResult, queueResult] = await Promise.all([
      api(`/api/threads/${encodeURIComponent(summary.id)}/turns?limit=${TURN_PAGE_SIZE}`, { timeoutMs: 45_000 }),
      api(`/api/threads/${encodeURIComponent(summary.id)}`),
      api(`/api/threads/${encodeURIComponent(summary.id)}/queue`),
    ]);
    if (version !== state.selectionVersion) return;
    state.selected = { ...summary, ...threadObject(threadResult) };
    renderModelControls();
    state.historyItems = entriesFromTurns(turnsResult);
    state.historyCursor = turnsResult.nextCursor || null;
    state.latestTurnId = latestTurnId(turnsResult);
    setSelectedQueue(queueResult);
    syncSelectedActivity();
    elements.chatTitle.textContent = titleOf(state.selected);
    elements.chatMeta.textContent = state.selected.cwd || t("threads.noCwd");
    hideBanner();
    renderMessages();
  } catch (error) {
    if (version !== state.selectionVersion) return;
    const info = errorInfo(error);
    showBanner(info.message, { retry: info.retryable ? () => selectThread(summary) : null });
    if (!silent) renderMessages();
  } finally {
    updateComposer();
  }
}

async function loadOlderTurns() {
  if (state.historyLoading || !state.historyCursor || !state.selected) return;
  const version = state.selectionVersion;
  const threadId = state.selected.id;
  state.historyLoading = true;
  renderMessages({
    preserveTop: true,
    previousHeight: elements.messages.scrollHeight,
    previousTop: elements.messages.scrollTop,
  });
  try {
    const cursor = encodeURIComponent(state.historyCursor);
    const result = await api(`/api/threads/${encodeURIComponent(threadId)}/turns?limit=${TURN_PAGE_SIZE}&cursor=${cursor}`, { timeoutMs: 45_000 });
    if (version !== state.selectionVersion) return;
    const known = new Set(state.historyItems.map((entry) => entry.id));
    const older = entriesFromTurns(result).filter((entry) => !known.has(entry.id));
    state.historyItems = [...older, ...state.historyItems];
    state.historyCursor = result.nextCursor || null;
  } catch (error) {
    if (version !== state.selectionVersion) return;
    const info = errorInfo(error);
    showBanner(info.message, { retry: info.retryable ? loadOlderTurns : null });
  } finally {
    if (version === state.selectionVersion) {
      state.historyLoading = false;
      renderMessages({
        preserveTop: true,
        previousHeight: elements.messages.scrollHeight,
        previousTop: elements.messages.scrollTop,
      });
    }
  }
}

async function loadItemDetail(entry) {
  if (!state.selected || !entry?.turnId || !entry?.id) return null;
  const threadId = encodeURIComponent(state.selected.id);
  const turnId = encodeURIComponent(entry.turnId);
  const itemId = encodeURIComponent(entry.id);
  const result = await api(`/api/threads/${threadId}/turns/${turnId}/items/${itemId}`, { timeoutMs: 45_000 });
  const text = textFrom(result?.item);
  if (text) entry.text = text;
  entry.detailAvailable = false;
  return text;
}

function mergeTurnDelta(result) {
  const incoming = entriesFromTurns(result, state.historyItems);
  if (result.resetRequired || !state.latestTurnId) {
    state.historyItems = incoming;
    state.historyCursor = result.nextCursor || null;
  } else {
    const turnIds = new Set(incoming.map((entry) => entry.turnId).filter(Boolean));
    const preserved = state.historyItems.filter((entry) => !entry.turnId || !turnIds.has(entry.turnId));
    state.historyItems = [...preserved, ...incoming];
  }
  state.latestTurnId = latestTurnId(result) || state.latestTurnId;
  state.streaming.clear();
}

async function syncSelectedThread() {
  if (!state.selected) return;
  if (state.historySyncPromise) {
    state.historySyncQueued = true;
    return state.historySyncPromise;
  }
  const selectedId = state.selected.id;
  const version = state.selectionVersion;
  const knownTurnId = state.latestTurnId || "";
  state.historySyncPromise = (async () => {
    const query = new URLSearchParams({ limit: String(TURN_PAGE_SIZE) });
    if (knownTurnId) query.set("knownTurnId", knownTurnId);
    const [result, queueResult] = await Promise.all([
      api(`/api/threads/${encodeURIComponent(selectedId)}/sync?${query}`, { timeoutMs: 45_000 }),
      api(`/api/threads/${encodeURIComponent(selectedId)}/queue`),
    ]);
    if (version !== state.selectionVersion || selectedId !== state.selected?.id) return;
    const nearBottom = isNearBottom();
    const previousHeight = elements.messages.scrollHeight;
    const previousTop = elements.messages.scrollTop;
    mergeTurnDelta(result);
    setSelectedQueue(queueResult);
    renderMessages();
    if (!nearBottom) elements.messages.scrollTop = previousTop + (elements.messages.scrollHeight - previousHeight);
  })().catch((error) => {
    const info = errorInfo(error);
    if (info.retryable) showBanner(info.message, { retry: () => syncSelectedThread() });
  }).finally(() => {
    state.historySyncPromise = null;
    if (state.historySyncQueued) {
      state.historySyncQueued = false;
      void syncSelectedThread();
    }
  });
  return state.historySyncPromise;
}

function draftKey(threadId) {
  return `codexBridge.draft.${threadId}`;
}

function updateComposer() {
  const selected = Boolean(state.selected);
  const recovering = state.connection === "degraded";
  const canConnect = state.ready && state.connection !== "offline" && !recovering;
  elements.messageInput.disabled = !selected || !canConnect || state.submitting || state.settingsSaving;
  elements.sendButton.disabled = elements.messageInput.disabled || !elements.messageInput.value.trim();
  const queued = state.selected ? Number(state.queuedByThread[state.selected.id] || 0) : 0;
  const willQueue = state.busy || state.externalWriter || queued > 0;
  elements.sendButton.textContent = willQueue ? t("actions.queue") : t("actions.send");
  elements.stopButton.classList.toggle("hidden", !state.busy || !state.activeTurnId);
  elements.stopButton.disabled = state.submitting;
  const canTakeOver = selected && state.externalWriter;
  elements.takeoverBar.classList.toggle("hidden", !canTakeOver);
  elements.takeoverButton.disabled = state.takingOver || state.connection === "offline";
  elements.takeoverButton.textContent = t(state.takingOver ? "actions.inspecting" : "actions.takeover");
  if (!selected) elements.composerHint.textContent = t("composer.select");
  else if (recovering) elements.composerHint.textContent = t("composer.recovering");
  else if (!canConnect) elements.composerHint.textContent = t("composer.disconnected");
  else if (state.externalWriter || (state.busy && !state.activeTurnId)) elements.composerHint.textContent = t("composer.otherClientQueue");
  else if (state.busy) elements.composerHint.textContent = t("composer.queueHint");
  else elements.composerHint.textContent = t("composer.keyboardHint");
  updateArchiveActions();
  renderModelControls();
}

const pinPending = new Set();

function isThreadPinned(threadId) {
  return threadLists().some((list) => list.pinnedThreadIds.includes(threadId));
}

async function toggleSelectedPin() {
  const threadId = state.selected?.id;
  if (!threadId || elements.drawerPinButton.disabled) return;
  const pinned = !isThreadPinned(threadId);
  pinPending.add(threadId);
  updateArchiveActions();
  closeActionDrawer({ restoreFocus: true });
  try {
    await api(`/api/threads/${encodeURIComponent(threadId)}/pin`, {
      method: "PATCH", body: JSON.stringify({ pinned }),
    });
    for (const list of threadLists()) {
      list.pinnedThreadIds = list.pinnedThreadIds.filter((id) => id !== threadId);
      if (pinned) list.pinnedThreadIds.push(threadId);
    }
    renderThreads();
    await loadThreads({ refresh: true });
  } catch (error) {
    showBanner(errorInfo(error).message);
  } finally {
    pinPending.delete(threadId);
    updateArchiveActions();
  }
}

function updateArchiveActions() {
  const pinId = state.selected?.id;
  const pinKey = isThreadPinned(pinId) ? "actions.unpin" : "actions.pin";
  elements.drawerPinLabel.dataset.i18n = pinKey;
  elements.drawerPinLabel.textContent = t(pinKey);
  elements.drawerPinButton.disabled = !pinId || state.selected?.localDraft || pinPending.has(pinId)
    || !state.ready || ["offline", "degraded"].includes(state.connection);
  const threadId = state.selected?.id;
  const queued = threadId ? Number(state.queuedByThread[threadId] || 0) : 0;
  const disabled = !threadId || state.busy || state.submitting || state.connection === "degraded" || queued > 0;
  elements.drawerArchiveThreadButton.disabled = disabled;
}

function resizeComposer() {
  const input = elements.messageInput;
  input.style.height = "auto";
  input.style.height = `${Math.min(180, Math.max(44, input.scrollHeight))}px`;
  updateComposer();
}

async function sendMessage(event) {
  event.preventDefault();
  if (!state.selected || state.submitting) return;
  const text = elements.messageInput.value.trim();
  if (!text) return;
  const threadId = state.selected.id;
  const queuedCount = Number(state.queuedByThread[threadId] || 0);
  const mode = state.busy || state.externalWriter || queuedCount > 0 ? "queue" : "start";
  const entry = { id: `local:${Date.now()}`, turnId: null, role: "user", text, type: mode === "queue" ? t("message.queued") : "userMessage", pending: true };
  state.historyItems.push(entry);
  elements.messageInput.value = "";
  localStorage.removeItem(draftKey(threadId));
  resizeComposer();
  renderMessages();
  state.submitting = true;
  updateComposer();
  try {
    const result = await api(`/api/threads/${encodeURIComponent(threadId)}/send`, {
      method: "POST",
      body: JSON.stringify({ text, mode, expectedTurnId: state.activeTurnId, ...selectedModelSettings() }),
      timeoutMs: 45_000,
    });
    entry.pending = false;
    if (result?.mode === "start") {
      const turnId = result?.turn?.id || null;
      if (turnId) {
        entry.turnId = turnId;
        state.activeTurnId = turnId;
        state.activeTurns[threadId] = turnId;
      }
      state.busy = true;
      updateTurnState();
    } else if (result?.mode === "queue") {
      state.historyItems = state.historyItems.filter((item) => item !== entry);
      upsertSelectedQueue(result.item || { id: result.queueId, threadId, text, position: result.position });
      state.externalWriter ||= result.item?.reason === "thread_in_use";
      state.queuedByThread[threadId] = Math.max(Number(state.queuedByThread[threadId] || 0), Number(result.position || 1));
      toast(t("toast.queued", { position: result.position || 1 }));
    } else {
      toast(t("toast.steered"));
    }
    renderMessages();
  } catch (error) {
    const info = errorInfo(error);
    entry.pending = false;
    state.historyItems.push({ id: `error:${Date.now()}`, role: "error", text: info.message, type: "sendError", pending: false });
    if (info.code === "turn_active" && info.details?.turnId) {
      state.activeTurnId = info.details.turnId;
      state.activeTurns[threadId] = info.details.turnId;
      state.busy = true;
      updateTurnState();
    }
    elements.messageInput.value = text;
    localStorage.setItem(draftKey(threadId), text);
    resizeComposer();
    showBanner(info.message, { retry: info.retryable ? () => elements.composer.requestSubmit() : null });
    renderMessages();
  } finally {
    state.submitting = false;
    updateComposer();
    elements.messageInput.focus();
  }
}

async function cancelQueuedMessage(entry) {
  if (!state.selected || !entry?.queueId || entry.cancelling) return;
  const threadId = state.selected.id;
  entry.cancelling = true;
  renderMessages();
  try {
    const result = await api(`/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(entry.queueId)}`, {
      method: "DELETE",
    });
    state.queuedMessages = state.queuedMessages.filter((item) => item.queueId !== entry.queueId);
    state.queuedByThread[threadId] = Number(result.remaining || 0);
    if (!state.queuedMessages.some((item) => item.reason === "thread_in_use")) state.externalWriter = false;
    toast(t("toast.queueCancelled"));
  } catch (error) {
    entry.cancelling = false;
    const info = errorInfo(error);
    showBanner(info.message, { retry: info.retryable ? () => cancelQueuedMessage(entry) : null });
  } finally {
    updateTurnState();
    renderMessages();
  }
}

async function takeoverConversation() {
  const selected = state.selected;
  if (!selected || !state.externalWriter || state.takingOver) return;
  const threadId = selected.id;
  state.takingOver = true;
  updateComposer();
  const headers = { "X-Codex-Bridge-Takeover": "2" };
  try {
    const preflight = await api(`/api/threads/${encodeURIComponent(threadId)}/takeover`, { headers, timeoutMs: 35_000 });
    if (!preflight.available && preflight.reason !== "owner_missing") {
      showBanner(t(`takeover.${preflight.reason}`, {
        count: preflight.owner?.lockedThreadCount || 0,
      }));
      return;
    }
    if (preflight.available && !window.confirm(t(preflight.mode === "desktop" ? "takeover.desktopConfirm" : "takeover.confirm", {
      title: titleOf(selected),
      pid: preflight.owner?.pid || t("status.unknown"),
    }))) return;

    const result = await api(`/api/threads/${encodeURIComponent(threadId)}/takeover`, {
      method: "POST",
      headers,
      body: JSON.stringify({ token: preflight.token || null, owner: preflight.owner || null, mode: preflight.mode, queueId: preflight.queueId }),
      timeoutMs: 75_000,
    });
    if (!result.handedOff && (!result.acquired || !result.turnId)) throw new Error(t("errors.takeover_not_acquired"));
    if (result.handedOff) state.desktopDispatchThread = threadId;
    state.externalWriter = false;
    hideBanner();
    toast(t(result.handedOff ? "toast.desktopDispatch" : "toast.takeoverComplete"));
    await syncSelectedThread();
  } catch (error) {
    const info = errorInfo(error);
    if (info.code === "desktop_delivery_unconfirmed") await syncSelectedThread();
    showBanner(info.message, { retry: info.retryable ? takeoverConversation : null });
  } finally {
    state.takingOver = false;
    updateComposer();
  }
}

async function stopTurn() {
  if (!state.selected || !state.activeTurnId || state.submitting) return;
  state.submitting = true;
  updateComposer();
  try {
    await api(`/api/threads/${encodeURIComponent(state.selected.id)}/interrupt`, {
      method: "POST",
      body: JSON.stringify({ turnId: state.activeTurnId }),
    });
    toast(t("toast.stopSent"));
  } catch (error) {
    showBanner(errorInfo(error).message);
  } finally {
    state.submitting = false;
    updateComposer();
  }
}

function clearSelectedThread() {
  state.selectionVersion += 1;
  state.selected = null;
  state.historyItems = [];
  state.queuedMessages = [];
  state.historyLoading = false;
  state.historyCursor = null;
  state.latestTurnId = null;
  state.activeTurnId = null;
  state.busy = false;
  state.externalWriter = false;
  state.streaming.clear();
  closeModelSettings();
  renderModelControls();
  elements.chatTitle.textContent = t(state.threadClient === "openclaw" ? "threads.selectOpenClaw" : "threads.select");
  elements.chatMeta.textContent = t(state.threadClient === "openclaw" ? "threads.selectHelpOpenClaw" : "threads.selectHelp");
  elements.messageInput.value = "";
  resizeComposer();
  renderMessages();
  renderRequests();
  updateTurnState();
}

async function archiveSelectedThread() {
  const selected = state.selected;
  if (!selected || elements.drawerArchiveThreadButton.disabled || archivingThreadId) return;
  if (!window.confirm(t("archive.confirm", { title: titleOf(selected) }))) return;
  const threadId = selected.id;
  archivingThreadId = threadId;
  state.submitting = true;
  closeActionDrawer();
  updateComposer();
  try {
    await api(`/api/threads/${encodeURIComponent(threadId)}/archive`, { method: "POST" });
    removeThreadFromLists(threadId);
    delete state.queuedByThread[threadId];
    try { localStorage.removeItem(draftKey(threadId)); } catch {}
    if (state.selected?.id === threadId) clearSelectedThread();
    renderThreads();
    toast(t("toast.archived"));
    await loadThreads({ preserveSelection: false });
  } catch (error) {
    const info = errorInfo(error);
    showBanner(info.message, { retry: info.retryable ? archiveSelectedThread : null });
  } finally {
    archivingThreadId = null;
    state.submitting = false;
    updateComposer();
  }
}

function handleEvent(event) {
  const { method, params = {} } = event;
  if (method === "bridge/snapshot" || method === "bridge/state") {
    syncSnapshot(params);
    setConnection(params.ready ? (params.appServer?.degraded ? "degraded" : "online") : "connecting", Boolean(params.ready));
    return;
  }
  if (method === "bridge/request") {
    state.requests.set(params.requestId, params);
    renderRequests();
    return;
  }
  if (method === "bridge/requestResolved") {
    state.requests.delete(params.requestId);
    renderRequests();
    return;
  }

  const threadId = eventThreadId(params);
  const turnId = eventTurnId(params);
  if (method === "thread/settings/updated" && threadId) {
    const settings = params.threadSettings || {};
    updateSelectedSettings(threadId, settings.model, settings.effort);
    renderModelControls();
    renderThreads();
    return;
  }
  if (method === "bridge/messageQueued" && threadId) {
    state.queuedByThread[threadId] = Math.max(Number(state.queuedByThread[threadId] || 0), Number(params.position || 1));
    if (threadId === state.selected?.id && params.item) {
      upsertSelectedQueue(params.item);
      updateTurnState();
      renderMessages();
    } else updateArchiveActions();
    return;
  }
  if (method === "bridge/messageDequeued" && threadId) {
    state.queuedByThread[threadId] = Number(params.remaining || 0);
    if (threadId === state.selected?.id) {
      state.queuedMessages = state.queuedMessages.filter((item) => item.queueId !== params.queueId);
      if (!state.queuedMessages.some((item) => item.reason === "thread_in_use")) state.externalWriter = false;
      updateTurnState();
      renderMessages();
    } else updateArchiveActions();
    return;
  }
  if (method === "bridge/messageQueueCancelled" && threadId) {
    state.queuedByThread[threadId] = Number(params.remaining || 0);
    if (threadId === state.selected?.id) {
      state.queuedMessages = state.queuedMessages.filter((item) => item.queueId !== params.queueId);
      if (!state.queuedMessages.some((item) => item.reason === "thread_in_use")) state.externalWriter = false;
      updateTurnState();
      renderMessages();
    } else updateArchiveActions();
    return;
  }
  if (method === "bridge/messageQueueWaiting" && threadId === state.selected?.id && params.code === "thread_in_use") {
    state.externalWriter = true;
    const item = state.queuedMessages.find((queued) => queued.queueId === params.queueId);
    if (item) item.reason = "thread_in_use";
    updateTurnState();
    return;
  }
  if (method === "bridge/threadTakeover" && threadId === state.selected?.id) {
    state.externalWriter = false;
    updateTurnState();
    return;
  }
  if (method === "thread/archived" && threadId && threadId !== archivingThreadId) {
    removeThreadFromLists(threadId);
    if (state.selected?.id === threadId) {
      clearSelectedThread();
      void loadThreads({ preserveSelection: false });
    } else {
      renderThreads();
    }
    return;
  }
  if (method === "turn/started" && threadId && turnId) {
    state.activeTurns[threadId] = turnId;
    if (threadId === state.selected?.id) {
      state.activeTurnId = turnId;
      state.busy = true;
      updateTurnState();
    }
    renderThreads();
  }
  if (method === "thread/status/changed" && threadId === state.selected?.id) {
    const type = params.status?.type || params.status;
    if (type === "active") {
      state.busy = true;
      updateTurnState();
    } else if (type === "idle" || type === "notLoaded") {
      state.busy = false;
      state.activeTurnId = null;
      updateTurnState();
    }
  }
  if (threadId && state.selected && threadId !== state.selected.id) return;

  if (method === "error" && threadId === state.selected?.id && threadId && params.willRetry !== true) {
    recordTurnError({ id: turnId || state.activeTurnId, status: "failed", error: params.error });
  }

  if (method.includes("agentMessage") && method.endsWith("delta")) {
    const delta = textFrom(params.delta ?? params);
    if (!delta) return;
    const itemId = params.itemId || `stream:${turnId || "current"}`;
    let entry = state.streaming.get(itemId);
    if (!entry) {
      entry = { id: itemId, turnId, role: "agent", text: "", type: "agentMessage", pending: true };
      state.streaming.set(itemId, entry);
      state.historyItems.push(entry);
      renderMessages();
    }
    entry.text += delta;
    const body = elements.messages.querySelector(`[data-entry-id="${CSS.escape(entry.id)}"] .message-body`);
    if (body) scheduleStreamRender(body, entry);
    if (isNearBottom()) scrollToBottom(false);
  }

  if (method === "turn/completed") {
    if (threadId) delete state.activeTurns[threadId];
    state.activeTurnId = null;
    state.busy = false;
    state.streaming.clear();
    const status = params.turn?.status || "completed";
    if (status === "failed" || params.turn?.error) {
      recordTurnError(params.turn);
      updateTurnState("error", t("turn.failed"));
    } else {
      updateTurnState("idle", status === "interrupted" ? t("turn.stopped") : t("turn.completed"));
    }
    renderThreads();
    if (state.selected) setTimeout(() => syncSelectedThread(), 350);
  }
}

function recordTurnError(turn) {
  const entry = turnErrorEntry(turn);
  if (!entry) return;
  const existing = state.historyItems.find((item) => item.id === entry.id);
  if (existing) {
    if (turn.error) Object.assign(existing, entry);
  } else state.historyItems.push(entry);
  for (const item of state.historyItems) {
    if (item.turnId === entry.turnId) item.pending = false;
  }
  const nearBottom = isNearBottom();
  const previousTop = elements.messages.scrollTop;
  renderMessages();
  if (!nearBottom) elements.messages.scrollTop = previousTop;
}

function renderRequests() {
  const visible = [...state.requests.values()].filter((request) => !request.threadId || request.threadId === state.selected?.id);
  elements.requests.replaceChildren(...visible.map(requestCard));
}

function requestCard(request) {
  const card = document.createElement("section");
  card.className = "request-card";
  const title = document.createElement("h3");
  title.textContent = request.kind === "approval" ? t("request.approval") : request.kind === "userInput" ? t("request.userInput") : t("request.pending");
  card.append(title);

  if (request.kind === "approval") {
    const message = document.createElement("p");
    const command = Array.isArray(request.command) ? request.command.join(" ") : request.command;
    message.textContent = command || request.reason || t("request.allowPrompt");
    card.append(message, actionRow([
      [t("actions.allow"), () => respondRequest(request.requestId, { decision: "accept" })],
      [t("actions.allowSession"), () => respondRequest(request.requestId, { decision: "acceptForSession" })],
      [t("actions.decline"), () => respondRequest(request.requestId, { decision: "decline" })],
    ]));
  } else if (request.kind === "userInput") {
    const form = document.createElement("form");
    for (const question of request.questions || []) form.append(questionField(request.requestId, question));
    form.append(actionRow([[t("actions.submit"), () => submitUserInput(request, form)]]));
    form.addEventListener("submit", (event) => { event.preventDefault(); submitUserInput(request, form); });
    card.append(form);
  } else {
    const message = document.createElement("p");
    message.textContent = t("request.unsupported", { method: request.method });
    card.append(message);
  }
  return card;
}

function actionRow(actions) {
  const row = document.createElement("div");
  row.className = "request-actions";
  for (const [label, handler] of actions) {
    const button = document.createElement("button");
    button.type = label === t("actions.submit") ? "submit" : "button";
    button.textContent = label;
    if (label === t("actions.allow") || label === t("actions.submit")) button.className = "primary";
    button.addEventListener("click", (event) => {
      if (button.type === "submit") return;
      event.preventDefault();
      handler();
    });
    row.append(button);
  }
  return row;
}

function questionField(requestId, question) {
  const field = document.createElement("fieldset");
  field.className = "request-question";
  field.dataset.questionId = question.id;
  const legend = document.createElement("strong");
  legend.textContent = question.header || t("request.question");
  const detail = document.createElement("small");
  detail.textContent = question.question;
  field.append(legend, detail);
  if (question.options?.length) {
    for (const [index, option] of question.options.entries()) {
      const label = document.createElement("label");
      label.className = "option";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = `${requestId}:${question.id}`;
      input.value = option.label;
      input.required = true;
      if (index === 0) input.checked = true;
      const text = document.createElement("span");
      const main = document.createElement("b");
      main.textContent = option.label;
      const description = document.createElement("em");
      description.textContent = option.description;
      text.append(main, description);
      label.append(input, text);
      field.append(label);
    }
  } else {
    const input = document.createElement("input");
    input.type = question.isSecret ? "password" : "text";
    input.name = `${requestId}:${question.id}`;
    input.required = true;
    input.autocomplete = question.isSecret ? "off" : "on";
    field.append(input);
  }
  return field;
}

async function submitUserInput(request, form) {
  if (!form.reportValidity()) return;
  const answers = {};
  for (const question of request.questions || []) {
    const name = `${request.requestId}:${question.id}`;
    const input = form.elements.namedItem(name);
    const value = input instanceof RadioNodeList ? input.value : input?.value;
    answers[question.id] = [String(value || "")];
  }
  await respondRequest(request.requestId, { answers });
}

async function respondRequest(requestId, body) {
  try {
    await api(`/api/requests/${encodeURIComponent(requestId)}`, { method: "POST", body: JSON.stringify(body) });
    state.requests.delete(requestId);
    renderRequests();
    toast(t("toast.submitted"));
  } catch (error) {
    showBanner(errorInfo(error).message);
  }
}

function workspaceOptionsOpen() {
  return !elements.workspaceOptions.classList.contains("hidden");
}

function setWorkspaceOptionsOpen(open) {
  const next = Boolean(open && recentWorkspaces.length);
  elements.workspaceOptions.classList.toggle("hidden", !next);
  elements.newCwd.setAttribute("aria-expanded", String(next));
  elements.workspaceToggle.setAttribute("aria-expanded", String(next));
  if (!next) activeWorkspaceIndex = -1;
}

function renderWorkspaceOptions() {
  elements.workspaceOptions.replaceChildren(...recentWorkspaces.map(({ id, name }, index) => {
    const option = document.createElement("button");
    option.type = "button";
    option.className = `workspace-option${index === activeWorkspaceIndex ? " active" : ""}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", String(id === elements.newCwd.value));
    option.textContent = name;
    option.addEventListener("click", () => {
      elements.newCwd.value = id;
      elements.newCwd.textContent = name;
      setWorkspaceOptionsOpen(false);
      elements.workspaceToggle.focus();
    });
    return option;
  }));
}

function toggleWorkspaceOptions() {
  if (!recentWorkspaces.length) return;
  const open = !workspaceOptionsOpen();
  if (open) renderWorkspaceOptions();
  setWorkspaceOptionsOpen(open);
}

function moveWorkspaceSelection(offset) {
  if (!recentWorkspaces.length) return;
  if (!workspaceOptionsOpen()) setWorkspaceOptionsOpen(true);
  activeWorkspaceIndex = Math.max(0, Math.min(recentWorkspaces.length - 1, activeWorkspaceIndex + offset));
  renderWorkspaceOptions();
  elements.workspaceOptions.children[activeWorkspaceIndex]?.scrollIntoView({ block: "nearest" });
}

async function openNewThread() {
  void loadModels();
  elements.newThreadModal.classList.remove("hidden");
  setWorkspaceOptionsOpen(false);
  elements.newThreadHint.className = "form-hint";
  elements.newThreadHint.textContent = t("new.loadingWorkspaces");
  renderNewModelControls({ preserve: false });
  let remembered = state.selected?.projectId || "";
  try { remembered = localStorage.getItem("codexBridge.lastProjectId") || remembered; } catch {}
  try {
    const result = await api("/api/projects");
    recentWorkspaces = [{ id: "", name: t("new.noProject") }, ...(result.data || [])];
    const selectedProject = recentWorkspaces.find((project) => project.id === remembered) || recentWorkspaces[0];
    elements.newCwd.value = selectedProject.id;
    elements.newCwd.textContent = selectedProject.name;
    renderWorkspaceOptions();
    elements.workspaceToggle.disabled = recentWorkspaces.length === 0;
    elements.newThreadHint.textContent = recentWorkspaces.length ? t("new.workspacesFound", { count: recentWorkspaces.length }) : t("new.enterAbsolute");
  } catch (error) {
    recentWorkspaces = [{ id: "", name: t("new.noProject") }];
    renderWorkspaceOptions();
    elements.workspaceToggle.disabled = false;
    elements.newCwd.value = "";
    elements.newCwd.textContent = t("new.noProject");
    elements.newThreadHint.className = "form-hint error";
    elements.newThreadHint.textContent = errorInfo(error).message;
  }
  if (matchMedia("(pointer: fine)").matches) setTimeout(() => elements.newCwd.focus(), 0);
}

function closeNewThread() {
  setWorkspaceOptionsOpen(false);
  elements.newThreadModal.classList.add("hidden");
}

async function createThread(event) {
  event.preventDefault();
  const projectId = elements.newCwd.value || null;
  elements.createThreadButton.disabled = true;
  elements.newThreadHint.className = "form-hint";
  elements.newThreadHint.textContent = t("new.creating");
  try {
    const result = await api("/api/threads", {
      method: "POST",
      body: JSON.stringify({
        projectId,
        ephemeral: elements.ephemeralThread.checked,
        model: elements.newModelSelect.value || null,
        effort: elements.newEffortSelect.value || null,
      }),
      timeoutMs: 45_000,
    });
    const thread = threadObject(result);
    if (!thread.id) throw new Error(t("new.missingId"));
    // Projectless conversations do not erase the last associated project.
    if (projectId) {
      try { localStorage.setItem("codexBridge.lastProjectId", projectId); } catch {}
    }
    if (elements.newModelSelect.value) localStorage.setItem(MODEL_STORAGE_KEY, elements.newModelSelect.value);
    if (elements.newEffortSelect.value) localStorage.setItem(EFFORT_STORAGE_KEY, elements.newEffortSelect.value);
    if (state.threadClient !== "codex") switchThreadClient("codex", { reload: false });
    for (const list of threadLists()) {
      list.threads = [thread, ...list.threads.filter((item) => item.id !== thread.id)];
    }
    closeNewThread();
    await selectThread(thread, { isNew: true });
  } catch (error) {
    elements.newThreadHint.className = "form-hint error";
    elements.newThreadHint.textContent = errorInfo(error).message;
  } finally {
    elements.createThreadButton.disabled = false;
  }
}

const USAGE_RESET_STORAGE_KEY = "codexBridge.pendingUsageReset";
function readPendingUsageReset() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(USAGE_RESET_STORAGE_KEY));
    if (saved && typeof saved === "object" && typeof saved.idempotencyKey === "string" && saved.idempotencyKey) {
      return saved.creditId === undefined
        ? { idempotencyKey: saved.idempotencyKey }
        : { idempotencyKey: saved.idempotencyKey, creditId: saved.creditId };
    }
  } catch {}
  return null;
}
let pendingUsageReset = readPendingUsageReset();
let usageSnapshot = null;
let usageBusy = false;
let usageAvailability = "usage.loading";
let usageFeedback = pendingUsageReset ? "usage.unknown" : null;

function renderUsage() {
  elements.usageAvailability.textContent = t(usageAvailability, { count: usageSnapshot?.availableCount });
  elements.usageFeedback.textContent = usageFeedback ? t(usageFeedback) : "";
  elements.usageFeedback.classList.toggle("hidden", !usageFeedback);
  elements.refreshUsage.disabled = usageBusy;
  elements.resetUsage.disabled = usageBusy || (!pendingUsageReset && !usageSnapshot?.reset);
  elements.resetUsage.textContent = t(pendingUsageReset && !usageBusy ? "usage.retry" : "usage.title");
}

function usageUnsupported(error) {
  return error.status === 404 || error.bridgeError?.code === "usage_reset_unsupported";
}

async function loadUsage() {
  if (usageBusy) return;
  usageBusy = true;
  usageSnapshot = null;
  usageAvailability = "usage.loading";
  renderUsage();
  try {
    usageSnapshot = await api("/api/usage");
    usageAvailability = usageSnapshot.availableCount == null ? "usage.unavailable" : "usage.available";
  } catch (error) {
    usageAvailability = usageUnsupported(error) ? "usage.unavailable" : "usage.readFailed";
  } finally {
    usageBusy = false;
    renderUsage();
  }
}

function finishUsageReset() {
  pendingUsageReset = null;
  try { sessionStorage.removeItem(USAGE_RESET_STORAGE_KEY); } catch {}
}

async function resetUsage() {
  const attempt = pendingUsageReset || usageSnapshot?.reset;
  if (usageBusy || !attempt) return;
  if (!pendingUsageReset && !window.confirm(t("usage.confirm"))) return;
  pendingUsageReset = attempt;
  try { sessionStorage.setItem(USAGE_RESET_STORAGE_KEY, JSON.stringify(attempt)); } catch {}
  usageBusy = true;
  usageFeedback = "usage.resetting";
  renderUsage();
  try {
    const { outcome } = await api("/api/usage/reset", { method: "POST", body: JSON.stringify(attempt) });
    if (["reset", "alreadyRedeemed", "noCredit", "nothingToReset"].includes(outcome)) {
      finishUsageReset();
      usageFeedback = outcome === "alreadyRedeemed" ? "usage.reset" : `usage.${outcome}`;
    } else {
      usageFeedback = "usage.unknown";
    }
  } catch (error) {
    if (usageUnsupported(error)) {
      finishUsageReset();
      usageSnapshot = null;
      usageAvailability = "usage.unavailable";
      usageFeedback = null;
      usageBusy = false;
      renderUsage();
      return;
    }
    if (error.status >= 400 && error.status < 500 && error.bridgeError?.retryable === false) {
      finishUsageReset();
      usageFeedback = "usage.resetFailed";
    } else {
      usageFeedback = "usage.unknown";
    }
  }
  usageBusy = false;
  await loadUsage();
}

function openUsage() {
  closeActionDrawer();
  if (!usageBusy && !pendingUsageReset) usageFeedback = null;
  elements.usageModal.showModal();
  void loadUsage();
}

function statusRows(snapshot) {
  const appServer = snapshot?.appServer || {};
  const http = snapshot?.metrics?.http || {};
  const rpc = snapshot?.metrics?.rpc || {};
  return [
    [t("status.bridge"), snapshot?.ready ? `v${snapshot.version} · ${t("status.ready")}` : `v${snapshot?.version || "?"} · ${t("status.notReady")}`, snapshot?.ready],
    [t("status.uptime"), snapshot ? t("status.seconds", { count: snapshot.uptimeSeconds }) : t("status.unknown"), true],
    [
      t("status.appServer"),
      `${appServer.degraded ? t("status.recovering") : (appServer.status || t("status.unknown"))}${appServer.pid ? ` · PID ${appServer.pid}` : ""}`,
      appServer.ready && !appServer.degraded,
    ],
    [t("status.restarts"), t("status.times", { count: appServer.restartCount || 0 }), (appServer.restartCount || 0) === 0],
    [t("status.eventClients"), String(snapshot?.eventClients ?? 0), true],
    [t("status.activeTasks"), String(Object.keys(snapshot?.activeTurns || {}).length), true],
    [t("status.http"), t("status.metric", { count: http.requestsTotal || 0, average: http.averageDurationMs || 0, errors: http.errorsTotal || 0 }), (http.errorsTotal || 0) === 0],
    [t("status.rpc"), t("status.metric", { count: rpc.requestsTotal || 0, average: rpc.averageDurationMs || 0, errors: rpc.errorsTotal || 0 }), (rpc.errorsTotal || 0) === 0],
    [t("status.permissions"), `${snapshot?.permissions?.sandboxMode || t("status.unknown")} / ${snapshot?.permissions?.approvalPolicy || t("status.unknown")}`, false],
  ];
}

function renderConnectionDetails(snapshot) {
  const nodes = [];
  for (const [label, value, good] of statusRows(snapshot)) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    dd.className = good ? "status-good" : "status-bad";
    nodes.push(dt, dd);
  }
  elements.connectionDetails.replaceChildren(...nodes);
}

async function refreshHealth({ show = false } = {}) {
  if (show) elements.connectionModal.classList.remove("hidden");
  try {
    const snapshot = await api("/api/health", { timeoutMs: 8000 });
    syncSnapshot(snapshot);
    setConnection(snapshot.appServer?.degraded ? "degraded" : "online", true);
    renderConnectionDetails(snapshot);
  } catch (error) {
    setConnection("offline", false);
    renderConnectionDetails(state.snapshot);
    if (show) showBanner(errorInfo(error).message, { retry: () => refreshHealth({ show: true }) });
  }
}

function connectEvents() {
  state.eventStream = new EventStreamController({
    onOpen: () => {
      const reconnecting = state.connection === "offline";
      setConnection(state.snapshot?.appServer?.degraded ? "degraded" : "online", true);
      if (reconnecting) void loadThreads({ preserveSelection: true, refresh: true, preserveLoaded: !state.threadsSearch });
      void syncSelectedThread();
    },
    onEvent: handleEvent,
    onOffline: () => setConnection("offline", false),
  });
  state.eventStream.start();
}

elements.menuButton.addEventListener("click", () => document.body.classList.contains("drawer-open") ? closeDrawer() : openDrawer());
elements.actionMenuButton.addEventListener("click", () => document.body.classList.contains("action-drawer-open") ? closeActionDrawer() : openActionDrawer());
elements.themeButton.addEventListener("click", toggleTheme);
elements.languageButton.addEventListener("click", toggleLanguage);
elements.drawerBackdrop.addEventListener("click", closeDrawer);
elements.actionDrawerBackdrop.addEventListener("click", () => closeActionDrawer({ restoreFocus: true }));
async function refreshAll() {
  elements.refreshButton.disabled = true;
  elements.drawerRefreshButton.disabled = true;
  await Promise.all([loadThreads({ preserveSelection: true, refresh: true }), refreshHealth(), loadModels()]);
  if (state.selected) await selectThread(state.selected, { silent: true });
  elements.refreshButton.disabled = false;
  elements.drawerRefreshButton.disabled = false;
  toast(t("toast.refreshed"));
}

elements.refreshButton.addEventListener("click", refreshAll);
elements.drawerRefreshButton.addEventListener("click", () => {
  closeActionDrawer({ restoreFocus: true });
  void refreshAll();
});
elements.drawerUsageButton?.addEventListener("click", openUsage);
elements.drawerArchiveThreadButton.addEventListener("click", archiveSelectedThread);
elements.drawerPinButton.addEventListener("click", toggleSelectedPin);
elements.drawerThemeButton.addEventListener("click", () => {
  toggleTheme();
  closeActionDrawer({ restoreFocus: true });
});
elements.drawerLanguageButton.addEventListener("click", () => {
  toggleLanguage();
  closeActionDrawer({ restoreFocus: true });
});
elements.drawerNewThreadButton.addEventListener("click", () => {
  closeActionDrawer({ restoreFocus: true });
  openNewThread();
});
elements.codexThreadFilter.addEventListener("click", () => switchThreadClient("codex"));
elements.openclawThreadFilter.addEventListener("click", () => switchThreadClient("openclaw"));
elements.loadMoreThreads.addEventListener("click", () => loadThreads({ append: true }));
elements.threadSearch.addEventListener("input", () => {
  clearTimeout(state.searchTimer);
  const search = elements.threadSearch.value.trim();
  if (search === state.threadsSearch) return;
  if (!search) void loadThreads();
  else state.searchTimer = setTimeout(() => loadThreads(), 320);
});
elements.bannerClose.addEventListener("click", hideBanner);
elements.bannerRetry.addEventListener("click", () => state.retryAction?.());
elements.messages.addEventListener("scroll", updateScrollControls);
elements.messages.addEventListener("toggle", updateScrollControls, true);
elements.scrollQuestion.addEventListener("click", scrollToPreviousQuestion);
new ResizeObserver(updateScrollControls).observe(elements.messages);
elements.scrollBottom.addEventListener("click", () => scrollToBottom());
elements.messageInput.addEventListener("input", () => {
  resizeComposer();
  if (state.selected) localStorage.setItem(draftKey(state.selected.id), elements.messageInput.value);
});
elements.messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    elements.composer.requestSubmit();
  }
});
elements.composer.addEventListener("submit", sendMessage);
elements.stopButton.addEventListener("click", stopTurn);
elements.takeoverButton.addEventListener("click", takeoverConversation);
elements.modelSettingsButton.addEventListener("click", openModelSettings);
elements.closeModelSettings.addEventListener("click", () => closeModelSettings({ restoreFocus: true }));
elements.modelSettingsModal.addEventListener("click", (event) => { if (event.target === elements.modelSettingsModal) closeModelSettings({ restoreFocus: true }); });
elements.modelSelect.addEventListener("change", changeSelectedModel);
elements.effortSelect.addEventListener("change", changeSelectedEffort);
elements.newThreadButton.addEventListener("click", openNewThread);
elements.newThreadForm.addEventListener("submit", createThread);
elements.newModelSelect.addEventListener("change", () => renderNewModelControls());
elements.workspaceToggle.addEventListener("click", toggleWorkspaceOptions);
elements.newCwd.addEventListener("click", toggleWorkspaceOptions);
elements.newCwd.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveWorkspaceSelection(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter" && workspaceOptionsOpen() && activeWorkspaceIndex >= 0) {
    event.preventDefault();
    elements.newCwd.value = recentWorkspaces[activeWorkspaceIndex].id;
    elements.newCwd.textContent = recentWorkspaces[activeWorkspaceIndex].name;
    setWorkspaceOptionsOpen(false);
  } else if (event.key === "Escape" && workspaceOptionsOpen()) {
    event.preventDefault();
    setWorkspaceOptionsOpen(false);
  }
});
elements.closeNewThread.addEventListener("click", closeNewThread);
elements.cancelNewThread.addEventListener("click", closeNewThread);
elements.newThreadModal.addEventListener("click", (event) => { if (event.target === elements.newThreadModal) closeNewThread(); });
elements.closeUsage?.addEventListener("click", () => elements.usageModal.close());
elements.refreshUsage?.addEventListener("click", loadUsage);
elements.resetUsage?.addEventListener("click", resetUsage);
elements.usageModal?.addEventListener("click", (event) => { if (event.target === elements.usageModal) elements.usageModal.close(); });
elements.usageModal?.addEventListener("close", () => elements.actionMenuButton.focus());
elements.connectionButton.addEventListener("click", () => {
  closeActionDrawer();
  refreshHealth({ show: true });
});
elements.closeConnection.addEventListener("click", () => elements.connectionModal.classList.add("hidden"));
elements.refreshConnection.addEventListener("click", () => refreshHealth({ show: true }));
elements.connectionModal.addEventListener("click", (event) => { if (event.target === elements.connectionModal) elements.connectionModal.classList.add("hidden"); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    state.eventStream?.stop();
  } else {
    state.eventStream?.start();
    refreshHealth();
    void loadThreads({ preserveSelection: true, refresh: true, preserveLoaded: !state.threadsSearch });
    void syncSelectedThread();
    void pwaController.checkForUpdate();
  }
});
window.addEventListener("online", () => {
  state.eventStream?.wake();
  void refreshHealth();
  void loadThreads({ preserveSelection: true, refresh: true, preserveLoaded: !state.threadsSearch });
  void syncSelectedThread();
});
window.addEventListener("offline", () => setConnection("offline", false));
compactActionLayout.addEventListener("change", (event) => {
  if (!event.matches) closeActionDrawer();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !elements.modelSettingsModal.classList.contains("hidden")) {
    closeModelSettings({ restoreFocus: true });
    return;
  }
  if (event.key === "Escape" && document.body.classList.contains("action-drawer-open")) {
    closeActionDrawer({ restoreFocus: true });
  }
});
document.addEventListener("bridge:languagechange", () => {
  syncThemeButton();
  setConnection(state.connection, state.ready);
  renderThreadClientSwitch();
  renderThreads();
  renderMessages();
  renderRequests();
  renderModelControls();
  renderNewModelControls();
  updateTurnState();
  if (state.selected) {
    elements.chatTitle.textContent = titleOf(state.selected);
    elements.chatMeta.textContent = state.selected.cwd || t("threads.noCwd");
  } else {
    elements.chatTitle.textContent = t(state.threadClient === "openclaw" ? "threads.selectOpenClaw" : "threads.select");
    elements.chatMeta.textContent = t(state.threadClient === "openclaw" ? "threads.selectHelpOpenClaw" : "threads.selectHelp");
  }
  if (!elements.connectionModal.classList.contains("hidden")) renderConnectionDetails(state.snapshot);
  if (elements.usageModal?.open) renderUsage();
});

setConnection(navigator.onLine ? "connecting" : "offline", false);
renderThreadClientSwitch();
renderMessages();
connectEvents();
setInterval(() => {
  state.eventStream?.checkLiveness();
  if (!document.hidden && state.connection === "online" && state.desktopDispatchThread === state.selected?.id) {
    void syncSelectedThread();
  }
}, 15_000);
void pwaController.start();

const launchUrl = new URL(window.location.href);
if (launchUrl.searchParams.get("action") === "new") {
  launchUrl.searchParams.delete("action");
  launchUrl.searchParams.delete("source");
  window.history.replaceState({}, "", `${launchUrl.pathname}${launchUrl.search}${launchUrl.hash}`);
  void openNewThread();
}
Promise.all([
  refreshHealth(),
  loadModels(),
  loadThreads({ preserveSelection: false }),
  api("/api/requests").then((result) => {
    for (const request of result.data || []) state.requests.set(request.requestId, request);
    renderRequests();
  }).catch(() => {}),
]);
