const desktop = window.__TAURI__?.core;
function native(command, args) {
  return desktop?.invoke(command, args).catch(error => console.warn(command, error));
}
if (desktop) document.documentElement.classList.add('desktop');

'use strict';
const get = id => document.getElementById(id);
const preferencesKey = 'next-up-reminders';
const appSizes = {compact: 0.8, small: 0.9, standard: 1};
const preferences = {minutes: 5, shake: true, focusSwitch: true, automaticUpdates: true, appSize: 'compact'};
try {
  const stored = JSON.parse(localStorage.getItem(preferencesKey));
  if (Object.hasOwn(appSizes, stored?.appSize)) preferences.appSize = stored.appSize;
  if ([0, 1, 3, 5, 10, 15, 30, 60].includes(stored?.minutes)) preferences.minutes = stored.minutes;
  if (typeof stored?.automaticUpdates === 'boolean') preferences.automaticUpdates = stored.automaticUpdates;
  if (typeof stored?.shake === 'boolean') preferences.shake = stored.shake;
  if (typeof stored?.focusSwitch === 'boolean') preferences.focusSwitch = stored.focusSwitch;
} catch {}
const interval = () => preferences.minutes * 60000;
const storageKey = 'next-up-priorities-v1';
const browserKey = 'next-up-work-browser';
const macDesktop = desktop && /Mac/.test(navigator.platform);
let workBrowser;
const alwaysOnTopKey = 'next-up-always-on-top';
let tasks = [];
let taskStoreReady = !desktop;
let savingTasks = false;
let pendingTasks;
try {
  const saved = localStorage.getItem(storageKey);
  if (saved) {
    const storedTasks = JSON.parse(saved);
    if (Array.isArray(storedTasks)) tasks = storedTasks;
  }
} catch {}
try { workBrowser = localStorage.getItem(browserKey); } catch {}
let next = Date.now() + interval();
let pinned = true;
try { pinned = localStorage.getItem(alwaysOnTopKey) !== 'false'; } catch {}
let recognition;
let captureCurrent = false;
let editingTask;
let menuTask;
let menuTrigger;
let shortcutOrder;
let clockSample;
let clockRequestPending = false;
const shortcutDefinitions = {
  previous: {label: 'Previous task', detail: -1, binding: 'Ctrl+Alt+BracketLeft'},
  next: {label: 'Next task', detail: 1, binding: 'Ctrl+Alt+BracketRight'},
  compose: {label: 'New task', detail: 0, binding: 'Ctrl+Alt+KeyN'},
  pause: {label: 'Pause / resume', detail: 'pause', binding: 'Ctrl+Alt+Space'},
};
const shortcutKey = 'next-up-shortcuts';
const bindings = Object.fromEntries(Object.entries(shortcutDefinitions).map(([action, item]) => [action, item.binding]));
const registeredShortcuts = {};
try {
  const saved = JSON.parse(localStorage.getItem(shortcutKey));
  for (const action of Object.keys(bindings)) {
    if (typeof saved?.[action] === 'string') bindings[action] = saved[action];
  }
} catch {}
const voice = get('voice');
const settings = get('settings');
let transcript = get('transcript');
const deadline = get('deadline');
const taskLink = get('task-link');
const taskLinkOpen = get('task-link-open');

function webLink(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {}
  return '';
}

if (desktop) taskLinkOpen.onclick = async event => {
  event.preventDefault();
  if (taskLinkOpen.getAttribute('aria-busy') === 'true') return;
  const url = taskLinkOpen.href;
  taskLinkOpen.setAttribute('aria-busy', 'true');
  taskLinkOpen.setAttribute('aria-disabled', 'true');
  taskLinkOpen.setAttribute('aria-label', 'Opening link');
  get('announcement').textContent = 'Opening link.';
  const feedback = new Promise(resolve => setTimeout(resolve, 300));
  try {
    await desktop.invoke('open_task_link', {url});
    get('announcement').textContent = 'Link sent to your browser.';
  } catch (error) {
    get('announcement').textContent = 'Could not open task link: ' + error;
  } finally {
    await feedback;
    taskLinkOpen.removeAttribute('aria-busy');
    taskLinkOpen.removeAttribute('aria-disabled');
    taskLinkOpen.removeAttribute('aria-label');
  }
};
const taskMenu = get('task-menu');
const speech = window.SpeechRecognition || window.webkitSpeechRecognition;
const deadlineSoon = 3 * 60 * 60 * 1000;
const deadlineFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});

function appendDeadline(description, task) {
  if (!Number.isFinite(task?.deadlineAt)) return;
  const time = document.createElement('time');
  time.className = 'task-deadline';
  time.dateTime = new Date(task.deadlineAt).toISOString();
  time.textContent = 'Due ' + deadlineFormat.format(task.deadlineAt);
  description.append(time);
}

function render() {
  closeTaskMenu();
  const list = get('tasks');
  const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const glanceFocus = get('glance-focus');
  const glanceNext = get('glance-next');
  const previousGlance = new Map(animate && glanceFocus.getClientRects().length
    ? [glanceFocus, ...glanceNext.children].map(row => [row.dataset.id, row.getBoundingClientRect().top])
    : []);
  glanceFocus.getAnimations().forEach(animation => animation.cancel());
  const previous = new Map(animate ? [...list.children].filter(row => row.getClientRects().length).map(row => [
    row.dataset.id, row.getBoundingClientRect().top
  ]) : []);
  const active = tasks.filter(task => !task.done);
  const completed = tasks.filter(task => task.done);
  get('remaining').textContent = active.length + ' remaining';
  const focus = displayedPriority();
  get('glance-focus').dataset.id = focus?.id ?? '';
  get('glance-name').textContent = focus?.name ?? 'No upcoming tasks';
  const glanceDescription = get('glance-description');
  glanceDescription.querySelector('.task-deadline')?.remove();
  appendDeadline(glanceDescription, focus);
  const link = webLink(focus?.link);
  taskLinkOpen.hidden = !link;
  if (link) {
    taskLinkOpen.href = link;
    taskLinkOpen.title = new URL(link).host;
  } else {
    taskLinkOpen.removeAttribute('href');
    taskLinkOpen.removeAttribute('title');
  }
  get('glance-focus').classList.toggle('tracking', focus?.startedAt != null);
  get('glance-time').title = focus?.startedAt != null ? 'Time tracking is running' : 'Timer paused';
  get('glance-next').replaceChildren(...active.filter(task => task !== focus).slice(0, 2).map(task => {
    const row = document.createElement('li');
    const description = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'glance-preview-name';
    const time = document.createElement('span');
    name.textContent = task.name;
    time.className = 'glance-time';
    description.append(name);
    appendDeadline(description, task);
    row.append(description, time);
    row.dataset.id = task.id;
    return row;
  }));
  const visible = [...active, ...completed].slice(0, 5);
  const rows = visible.map(task => {
    const row = document.createElement('li');
    const running = task.startedAt != null;
    row.className = task.done ? 'task done' : running ? 'task running' : 'task';
    row.dataset.id = task.id;
    const handle = document.createElement('span');
    handle.className = 'drag-handle';
    handle.textContent = '⠿';
    handle.setAttribute('aria-hidden', 'true');
    const reorderable = !task.done && !running;
    handle.classList.toggle('reorderable', reorderable);
    handle.title = reorderable ? 'Drag to reorder' : running ? 'In-progress task stays first' : 'Completed task';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = task.done;
    box.setAttribute('aria-label', (task.done ? 'Reopen ' : 'Complete ') + task.name);
    const description = document.createElement('div');
    description.className = 'task-description';
    const name = document.createElement('button');
    name.className = 'task-text';
    name.textContent = task.name;
    name.title = 'Edit task description';
    name.setAttribute('aria-label', 'Edit ' + task.name);
    name.onclick = () => editTask(task, name);
    if (running) {
      const status = document.createElement('span');
      status.className = 'sr';
      status.textContent = 'In progress';
      description.append(status);
    }
    description.append(name);
    appendDeadline(description, task);
    const time = document.createElement(task.done ? 'span' : 'button');
    time.className = 'task-time';
    time.title = task.done ? 'Total tracked time' : 'Start or resume tracking';
    if (!task.done) {
      time.setAttribute('aria-label', 'Track time on ' + task.name);
      time.setAttribute('aria-pressed', String(running));
      row.onclick = event => {
        if (event.target.closest('.drag-handle, input, .task-playback, .task-text, .task-editor')) return;
        startTask(task);
        findRow(task.id)?.querySelector('.task-time').focus();
      };
    }
    row.append(handle, box, description, time);
    row.oncontextmenu = event => openTaskMenu(event, task, name);
    row.onkeydown = event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        openTaskMenu(event, task, event.target);
      }
    };
    box.onchange = () => {
      task.done = box.checked;
      if (task.done && running) stopTask(task);
      if (task.done) tasks = tasks.filter(item => item !== task).concat(task);
      update();
      findRow(task.id)?.querySelector('input').focus();
    };
    if (task.done) return row;

    const playback = document.createElement('button');
    playback.type = 'button';
    playback.className = 'task-playback';
    const action = running ? 'Pause timer' : 'Start timer';
    playback.title = action;
    playback.setAttribute('aria-label', action + ' for ' + task.name);
    playback.onclick = () => {
      if (running) {
        stopTask(task);
        update();
        get('announcement').textContent = 'Timer paused.';
      } else {
        startTask(task);
      }
      findRow(task.id)?.querySelector('.task-playback').focus();
    };
    row.append(playback);
    if (reorderable) enableTaskDrag(handle, row, list);
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'Add a priority to get started.';
    rows.push(empty);
  }
  list.replaceChildren(...rows);
  updateTimes(Date.now());
  if (previousGlance.size && glanceFocus.getClientRects().length) {
    const glanceRows = [glanceFocus, ...glanceNext.children];
    const positions = glanceRows.map(row => row.getBoundingClientRect().top);
    glanceRows.forEach((row, index) => {
      const before = previousGlance.get(row.dataset.id);
      const offset = before == null ? 12 : before - positions[index];
      if (!offset) return;
      row.animate([
        {transform: 'translateY(' + offset + 'px)', opacity: before == null ? 0 : .72},
        {transform: 'translateY(0)', opacity: 1}
      ], {duration: 420, easing: 'cubic-bezier(.22,.8,.25,1)'});
    });
  }
  if (animate && previous.size) {
    const positions = rows.map(row => row.getBoundingClientRect().top);
    rows.forEach((row, index) => {
      const before = previous.get(row.dataset.id);
      const offset = before == null ? -10 : before - positions[index];
      if (!offset || !row.getClientRects().length) return;
      row.animate([
        {transform: 'translateY(' + offset + 'px)', opacity: before == null ? 0 : 1},
        {transform: 'translateY(0)', opacity: 1}
      ], {duration: 340, easing: 'cubic-bezier(.2,.8,.2,1)'});
    });
  }
}

function editTask(task, button) {
  const editor = document.createElement('input');
  editor.className = 'task-editor';
  editor.value = task.name;
  editor.setAttribute('aria-label', 'Edit task description');
  button.replaceWith(editor);
  function finish(save, refocus) {
    if (!editor.isConnected) return;
    editor.onblur = null;
    const name = editor.value.trim();
    if (save && name && name !== task.name) {
      const row = editor.closest('.task');
      for (const control of row.querySelectorAll('[aria-label]:not(.task-editor)')) {
        const label = control.getAttribute('aria-label');
        if (label.includes(task.name)) control.setAttribute('aria-label', label.replace(task.name, () => name));
      }
      task.name = name;
      button.textContent = name;
      button.setAttribute('aria-label', 'Edit ' + name);
      if (get('glance-focus').dataset.id === task.id) {
        get('glance-name').textContent = name;
      }
      const preview = [...get('glance-next').children].find(row => row.dataset.id === task.id);
      if (preview) preview.querySelector('.glance-preview-name').textContent = name;
      persist();
    }
    editor.replaceWith(button);
    if (refocus) button.focus();
  }
  editor.onblur = () => finish(true, false);
  editor.onkeydown = event => {
    if (event.isComposing || (event.key !== 'Escape' && event.key !== 'Enter')) return;
    event.preventDefault();
    finish(event.key === 'Enter', true);
  };
  editor.focus();
  editor.setSelectionRange(editor.value.length, editor.value.length);
}

function currentTask() {
  return tasks.find(task => task.startedAt != null);
}

function displayedPriority() {
  return currentTask() ?? tasks.find(task => !task.done);
}

function sampleTrackingClock() {
  const task = currentTask();
  if (!task) {
    clockSample = undefined;
    return;
  }
  function checkpoint(millis) {
    if (currentTask() !== task || !Number.isFinite(millis)) return;
    const previous = clockSample;
    clockSample = {task, millis};
    if (previous?.task !== task) return;
    const delta = millis - previous.millis;
    if (delta <= 0 || (!desktop && delta > 2500)) return;
    task.trackedMs = (task.trackedMs ?? 0) + delta;
    persist();
    updateTimes(Date.now());
  }
  if (!desktop) {
    checkpoint(Date.now());
  } else if (!clockRequestPending) {
    clockRequestPending = true;
    native('awake_millis').then(checkpoint).finally(() => {
      clockRequestPending = false;
      if (currentTask() !== task) sampleTrackingClock();
    });
  }
}

function stopTask(task) {
  if (!task) return;
  if (!desktop) sampleTrackingClock();
  delete task.startedAt;
  clockSample = undefined;
}

function startTask(task, fromShortcut = false) {
  if (!fromShortcut) shortcutOrder = undefined;
  const previous = currentTask();
  if (previous === task) return;
  stopTask(previous);
  task.startedAt = Date.now();
  tasks = [task, ...tasks.filter(item => item !== task)];
  update();
  sampleTrackingClock();
  get('announcement').textContent = 'Tracking time on ' + task.name + '.';
}

function updateTimes(now) {
  const focus = displayedPriority();
  function writeTime(time, task) {
    if (!time || !task) return;
    const seconds = Math.floor((task.trackedMs ?? 0) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const minuteStamp = hours ? `${hours}:${String(minutes).padStart(2, '0')}` : String(minutes);
    const stamp = `${minuteStamp}:${String(seconds % 60).padStart(2, '0')}`;
    if (time.textContent !== stamp) time.textContent = stamp;
  }
  get('glance-time').hidden = !focus;
  for (const row of [get('glance-focus'), ...get('tasks').children, ...get('glance-next').children]) {
    const task = tasks.find(task => task.id === row.dataset.id);
    writeTime(row.querySelector('#glance-time, .task-time, .glance-time'), task);
    const remaining = task?.deadlineAt - now;
    row.querySelector('.task-deadline')?.classList.toggle('due-soon', !task?.done && remaining >= 0 && remaining <= deadlineSoon);
  }
}

function findRow(id) {
  return [...get('tasks').children].find(row => row.dataset.id === id);
}

function update() {
  persist();
  render();
}

function taskStorageStatus(message = '') {
  const status = get('task-storage-status');
  status.textContent = message;
  status.hidden = !message;
}

function mirrorTasks() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(tasks));
    if (!desktop) taskStorageStatus();
  } catch {
    if (!desktop) taskStorageStatus('Could not save tasks to browser storage.');
  }
}

function persist() {
  if (!taskStoreReady) return;
  mirrorTasks();
  if (!desktop) return;
  pendingTasks = structuredClone(tasks);
  void flushTasks();
}

async function flushTasks() {
  if (savingTasks || !pendingTasks) return;
  savingTasks = true;
  try {
    while (pendingTasks) {
      const snapshot = pendingTasks;
      pendingTasks = undefined;
      try {
        await desktop.invoke('save_tasks', {tasks: snapshot});
        taskStorageStatus();
      } catch (error) {
        pendingTasks ??= snapshot;
        taskStorageStatus('Could not save tasks. Next Up will retry.');
        console.warn('save_tasks', error);
        break;
      }
    }
  } finally {
    savingTasks = false;
  }
}

async function loadTasks() {
  if (!desktop) return;
  try {
    const saved = await desktop.invoke('load_tasks');
    taskStoreReady = true;
    if (Array.isArray(saved)) {
      tasks = saved;
      mirrorTasks();
    } else if (tasks.length) {
      persist();
    }
  } catch (error) {
    taskStorageStatus('Could not load the task file. Task changes will not be saved.');
    console.warn('load_tasks', error);
  }
}

function enableTaskDrag(handle, row, list) {
  let origin;
  let target;
  handle.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    origin = {x: event.clientX, y: event.clientY};
  };
  handle.onpointermove = event => {
    if (!origin || !handle.hasPointerCapture(event.pointerId)) return;
    if (!row.classList.contains('dragging') &&
        Math.hypot(event.clientX - origin.x, event.clientY - origin.y) < 4) return;
    row.classList.add('dragging');
    const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest('.task');
    const next = hit && hit !== row && list.contains(hit) && !hit.matches('.running, .done') ? hit : null;
    if (next === target) return;
    target?.classList.remove('over');
    target = next;
    target?.classList.add('over');
  };
  handle.onpointerup = event => {
    if (handle.hasPointerCapture(event.pointerId) && target) reorder(row.dataset.id, target.dataset.id);
  };
  handle.onlostpointercapture = () => {
    origin = undefined;
    row.classList.remove('dragging');
    target?.classList.remove('over');
    target = undefined;
  };
}

function reorder(fromId, toId) {
  const from = tasks.findIndex(task => task.id === fromId);
  const to = tasks.findIndex(task => task.id === toId);
  if (from < 0 || to < 0 || tasks[from].startedAt != null || tasks[to].startedAt != null) return;
  const [item] = tasks.splice(from, 1);
  tasks.splice(to, 0, item);
  shortcutOrder = undefined;
  update();
  get('announcement').textContent = item.name + ' moved.';
}

function show(focus = false) {
  get('widget').classList.remove('closed');
  get('widget').inert = false;
  clearTimeout(nativeHideTimer);
  native('show_widget');
  if (focus) expandFromGlance();
}

function expandFromGlance() {
  get('expand').setAttribute('aria-pressed', 'true');
  get('expand').focus();
}

function setPinned(value) {
  pinned = value;
  get('settings-pin').checked = value;
  get('pin').setAttribute('aria-pressed', String(value));
  return native('pin_widget', { pinned: value });
}

function collapse() {
  clearTimeout(hoverExpandTimer);
  get('widget').classList.remove('hover-expanded');
  get('expand').setAttribute('aria-pressed', 'false');
  closeTaskMenu();
  if (get('widget').contains(document.activeElement)) document.activeElement.blur();
}

let nativeHideTimer;
function dismiss() {
  collapse();
  get('widget').classList.add('closed');
  get('widget').inert = true;
  if (desktop) nativeHideTimer = setTimeout(() => native('hide_widget'), 380);
  else get('show').focus();
  scheduleCheckIn();
}

let focusPulseTimeout;
let pulsingRows = [];

function pulseTask(task) {
  clearTimeout(focusPulseTimeout);
  for (const row of pulsingRows) row.classList.remove('focus-pulse');
  pulsingRows = [...document.querySelectorAll('#tasks .task, #glance-focus')]
    .filter(row => row.dataset.id === task.id);
  void get('widget').offsetWidth;
  for (const row of pulsingRows) row.classList.add('focus-pulse');
  focusPulseTimeout = setTimeout(() => {
    for (const row of pulsingRows) row.classList.remove('focus-pulse');
    pulsingRows = [];
  }, 1500);
}

function checkIn(now = Date.now()) {
  if (!preferences.minutes) return;
  next = now + interval();
  if (voice.open || settings.open) return;
  show();
  const widget = get('widget');
  if (preferences.shake && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    widget.animate(
      [0, -7, 7, -6, 5, -3, 2, 0].map(x => ({translate: `${x}px 0`})),
      {duration: 620, easing: 'ease-out'}
    );
  }
  widget.classList.remove('checkin-flash');
  void widget.offsetWidth;
  widget.classList.add('checkin-flash');
  get('announcement').textContent = 'Time for a focus check-in.';
}

function tick() {
  const now = Date.now();
  sampleTrackingClock();
  if (desktop) void flushTasks();
  updateTimes(now);
  if (!desktop && preferences.minutes && now >= next) checkIn(now);
  const seconds = Math.max(0, Math.ceil((next - now) / 1000));
  get('countdown').textContent = preferences.minutes ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') : 'Off';
}

function openTaskMenu(event, task, trigger) {
  event.preventDefault();
  menuTask = task;
  menuTrigger = trigger;
  taskMenu.hidden = false;
  const widget = get('widget').getBoundingClientRect();
  const anchor = trigger.getBoundingClientRect();
  const scale = appSizes[preferences.appSize];
  const x = ((event.clientX || anchor.left) - widget.left) / scale;
  const y = ((event.clientY || anchor.bottom) - widget.top) / scale;
  taskMenu.style.left = `${Math.max(6, Math.min(x, widget.width / scale - taskMenu.offsetWidth - 6))}px`;
  taskMenu.style.top = `${Math.max(6, Math.min(y, widget.height / scale - taskMenu.offsetHeight - 6))}px`;
  get('edit-task').focus();
}

function closeTaskMenu(restoreFocus = false) {
  if (taskMenu.hidden) return;
  taskMenu.hidden = true;
  if (restoreFocus) menuTrigger?.focus();
  menuTask = menuTrigger = undefined;
}

function deadlineInputValue(timestamp) {
  if (!Number.isFinite(timestamp)) return '';
  const local = new Date(timestamp);
  return new Date(timestamp - local.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function openVoice(other, task) {
  if (voice.open || settings.open) return;
  closeTaskMenu();
  editingTask = task;
  captureCurrent = other;
  voice.setAttribute('aria-label', task ? 'Edit task' : other ? 'New task' : 'New priorities');
  get('transcript').hidden = !other;
  get('bulk-transcript').hidden = other;
  transcript = get(other ? 'transcript' : 'bulk-transcript');
  transcript.value = task?.name ?? '';
  deadline.value = deadlineInputValue(task?.deadlineAt);
  taskLink.value = task?.link ?? '';
  taskLink.setCustomValidity('');
  transcript.oninput();
  get('mic').disabled = !speech;
  get('voice-status').textContent = speech ? '' : 'Dictation is unavailable in this browser.';
  show();
  voice.showModal();
  transcript.focus();
  sizeDesktop();
}

function resetMic() {
  recognition = undefined;
  get('mic').setAttribute('aria-label', 'Start dictation');
  get('mic').setAttribute('aria-pressed', 'false');
}

function toggleMic() {
  if (recognition) {
    recognition.stop();
    return;
  }
  const session = new speech();
  recognition = session;
  const prefix = transcript.value.trim();
  session.lang = document.documentElement.lang || 'en';
  session.continuous = true;
  session.onresult = event => {
    if (recognition !== session) return;
    const results = Array.from(event.results, result => result[0].transcript.trim());
    transcript.value = [prefix, ...results].filter(Boolean).join(captureCurrent ? ' ' : '\n');
    transcript.oninput();
  };
  session.onerror = () => {
    if (recognition !== session) return;
    get('voice-status').textContent = 'Couldn’t transcribe audio. Try again or type instead.';
    resetMic();
  };
  session.onend = () => {
    if (recognition !== session) return;
    resetMic();
    get('voice-status').textContent = '';
  };
  try {
    session.start();
    get('mic').setAttribute('aria-label', 'Stop dictation');
    get('mic').setAttribute('aria-pressed', 'true');
    get('voice-status').textContent = captureCurrent ? 'Listening…' : 'Listening… Pause between priorities.';
  } catch {
    resetMic();
    get('voice-status').textContent = 'Couldn’t start the microphone. Try again or type instead.';
  }
}

get('show').onclick = () => show(true);
get('glance-focus').onclick = expandFromGlance;
get('widget').onclick = event => {
  if (get('expand').getAttribute('aria-pressed') === 'true') return;
  if (event.target.closest('button, a, input, select, textarea, .task')) return;
  expandFromGlance();
};
let hoverExpandTimer;
get('widget').onpointerenter = event => {
  if (event.pointerType !== 'mouse') return;
  hoverExpandTimer = setTimeout(() => get('widget').classList.add('hover-expanded'), 300);
};
get('widget').onpointerleave = () => {
  clearTimeout(hoverExpandTimer);
  get('widget').classList.remove('hover-expanded');
};
get('expand').onclick = event => {
  const button = event.currentTarget;
  button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
};
get('close').onclick = dismiss;
function changePin(value) {
  setPinned(value);
  try { localStorage.setItem(alwaysOnTopKey, String(pinned)); } catch {}
}
get('pin').onclick = () => changePin(!pinned);
get('settings-pin').onchange = event => changePin(event.target.checked);
get('checkin-minutes').value = preferences.minutes;
get('settings-shake').checked = preferences.shake;
get('settings-switch').checked = preferences.focusSwitch;
function saveReminders() {
  try { localStorage.setItem(preferencesKey, JSON.stringify(preferences)); } catch {}
}
function applyAppSize() {
  get('app-size').value = preferences.appSize;
  document.documentElement.style.setProperty('--app-scale', appSizes[preferences.appSize]);
}
applyAppSize();
get('app-size').onchange = event => {
  preferences.appSize = event.target.value;
  applyAppSize();
  saveReminders();
  sizeDesktop();
};
function scheduleCheckIn() {
  next = Date.now() + interval();
  get('settings-shake').disabled = !preferences.minutes;
  native('schedule_checkin', {seconds: interval() / 1000});
  tick();
}
get('checkin-minutes').onchange = event => {
  preferences.minutes = Number(event.target.value);
  saveReminders();
  scheduleCheckIn();
};
get('settings-shake').onchange = event => {
  preferences.shake = event.target.checked;
  saveReminders();
};
function syncBrowserPreference() {
  if (macDesktop && workBrowser != null) {
    native('set_work_browser', {browser: preferences.focusSwitch ? workBrowser : 'skipped'});
  }
}
get('settings-switch').onchange = event => {
  preferences.focusSwitch = event.target.checked;
  saveReminders();
  syncBrowserPreference();
};
if (desktop) {
  const automatic = get('automatic-updates');
  const check = get('check-update');
  const confirmation = get('update-confirmation');
  const install = get('install-update');
  const decline = get('decline-update');
  const status = get('update-status');
  let available;
  let deferredVersion;
  let busy = false;
  let lastInteraction = Date.now();

  get('update-settings').hidden = false;
  automatic.checked = preferences.automaticUpdates;
  automatic.onchange = () => {
    preferences.automaticUpdates = automatic.checked;
    saveReminders();
    if (automatic.checked) void checkForUpdate(false);
  };
  for (const event of ['pointerdown', 'keydown']) {
    document.addEventListener(event, () => { lastInteraction = Date.now(); }, true);
  }

  function setBusy(value) {
    busy = value;
    check.disabled = install.disabled = decline.disabled = value;
  }

  function canRestartAutomatically() {
    return preferences.automaticUpdates && !settings.open && !voice.open && !editingTask &&
      !document.querySelector('.dragging') && Date.now() - lastInteraction >= 15000;
  }

  async function installUpdate(update, manual) {
    status.textContent = 'Downloading and verifying update…';
    await desktop.invoke('download_update', {version: update.version});
    if (!manual && !canRestartAutomatically()) {
      status.textContent = '';
      return;
    }
    while (savingTasks) await new Promise(resolve => setTimeout(resolve, 50));
    await flushTasks();
    if (!taskStoreReady || pendingTasks) throw new Error('Could not save tasks. Try updating again.');
    if (!manual && !canRestartAutomatically()) {
      status.textContent = '';
      return;
    }
    status.textContent = 'Installing update and restarting…';
    await desktop.invoke('install_update', {version: update.version});
  }

  async function checkForUpdate(manual) {
    if (busy || (!manual && !canRestartAutomatically())) return;
    setBusy(true);
    confirmation.hidden = true;
    status.textContent = manual ? 'Checking for updates…' : '';
    try {
      const version = await desktop.invoke('check_for_update');
      available = version ? {version} : undefined;
      if (!available) {
        if (manual) status.textContent = 'You’re up to date.';
      } else if (manual || settings.open) {
        if (manual || available.version !== deferredVersion) {
          get('update-title').textContent = 'Next Up ' + available.version + ' is available. Install now and restart?';
          confirmation.hidden = false;
        }
        status.textContent = '';
      } else if (available.version !== deferredVersion && canRestartAutomatically()) {
        await installUpdate(available, false);
      }
    } catch (error) {
      if (manual) status.textContent = 'Update check: ' + error;
      else {
        status.textContent = '';
        console.warn('Automatic update:', error);
      }
    } finally {
      setBusy(false);
    }
  }

  check.onclick = () => checkForUpdate(true);
  decline.onclick = () => {
    deferredVersion = available.version;
    confirmation.hidden = true;
    status.textContent = 'Installation postponed for this session. You can check again at any time.';
    check.focus();
  };
  install.onclick = async () => {
    if (busy || !available) return;
    setBusy(true);
    try {
      await installUpdate(available, true);
    } catch (error) {
      status.textContent = 'Could not install update: ' + error;
    } finally {
      setBusy(false);
    }
  };
  setTimeout(() => checkForUpdate(false), 20000);
  setInterval(() => checkForUpdate(false), 30 * 60 * 1000);
}

function openSettings() {
  if (settings.open || voice.open) return;
  settings.showModal();
  sizeDesktop();
}
get('open-settings').onclick = get('toolbar-settings').onclick = openSettings;
window.addEventListener('desktop-settings', openSettings);
settings.addEventListener('close', sizeDesktop);
window.addEventListener(desktop ? 'desktop-blur' : 'blur', () => {
  if (!voice.open && !settings.open) collapse();
});
get('capture').onclick = get('desktop-capture').onclick = () => openVoice(false);
get('different').onclick = () => openVoice(true);
get('edit-task').onclick = () => openVoice(true, menuTask);
document.addEventListener('pointerdown', event => {
  if (!taskMenu.contains(event.target)) closeTaskMenu();
});
function eventBinding(event) {
  if (event.isComposing || !/^(Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-2])|BracketLeft|BracketRight|Space)$/.test(event.code)) return;
  if (!event.ctrlKey && !event.altKey && !event.metaKey) return;
  return [
    event.ctrlKey && 'Ctrl',
    event.altKey && 'Alt',
    event.shiftKey && 'Shift',
    event.metaKey && 'Super',
    event.code,
  ].filter(Boolean).join('+');
}

function shortcutLabel(binding, compact = false) {
  const labels = {
    Alt: macDesktop ? (compact ? '⌥' : 'Option') : 'Alt',
    Ctrl: macDesktop && compact ? '⌃' : 'Ctrl',
    Super: macDesktop ? (compact ? '⌘' : 'Command') : (compact ? 'Win' : 'Super'),
    Shift: compact ? (macDesktop ? '⇧' : 'Shft') : 'Shift',
    BracketLeft: '[',
    BracketRight: ']',
  };
  return binding.split('+').map(part => labels[part] ?? part.replace(/^(Key|Digit)/, '')).join(compact && macDesktop ? '' : '+');
}

function renderShortcutGuide() {
  const guide = get('shortcut-guide');
  const labels = {previous: 'Prev', next: 'Next', compose: 'New', pause: 'Pause/Resume'};
  guide.replaceChildren(...Object.entries(shortcutDefinitions).map(([action, {label}]) => {
    const item = document.createElement('li');
    const key = document.createElement('kbd');
    key.textContent = shortcutLabel(bindings[action], true);
    item.setAttribute('aria-label', label + ' ' + shortcutLabel(bindings[action]));
    item.title = item.getAttribute('aria-label');
    item.append(key, ' ' + labels[action]);
    return item;
  }));
}

async function registerShortcut(action, binding) {
  if (!desktop) return;
  const registered = await desktop.invoke('set_task_shortcut', {action, binding, previous: registeredShortcuts[action] ?? null});
  if (registered) registeredShortcuts[action] = binding;
  return registered;
}

for (const [action, {label}] of Object.entries(shortcutDefinitions)) {
  const row = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'text';
  input.readOnly = true;
  input.value = shortcutLabel(bindings[action]);
  input.title = 'Focus this field and press a new shortcut';
  input.addEventListener('focus', () => {
    get('shortcut-status').textContent = 'Press a shortcut using Control, Alt, or Command.';
  });
  input.addEventListener('keydown', async event => {
    const binding = eventBinding(event);
    if (!binding || event.repeat) return;
    event.preventDefault();
    if (binding === bindings[action]) return;
    const status = get('shortcut-status');
    if (Object.entries(bindings).some(([other, value]) => other !== action && value === binding)) {
      status.textContent = 'That shortcut is already in use.';
      return;
    }
    const controls = get('shortcut-settings');
    if (controls.disabled) return;
    controls.disabled = true;
    try {
      const registered = await registerShortcut(action, binding);
      bindings[action] = binding;
      input.value = shortcutLabel(binding);
      try { localStorage.setItem(shortcutKey, JSON.stringify(bindings)); } catch {}
      renderShortcutGuide();
      status.textContent = desktop && !registered ? 'Saved for use while Next Up is focused.' : 'Shortcut saved.';
    } catch {
      status.textContent = 'That shortcut could not be registered. Try another combination.';
    } finally {
      controls.disabled = false;
    }
  });
  row.append(label, input);
  get('shortcut-controls').append(row);
}
renderShortcutGuide();

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !taskMenu.hidden) {
    event.preventDefault();
    closeTaskMenu(true);
    return;
  }
  if (event.key === 'Tab' && !taskMenu.hidden) closeTaskMenu(true);
  const binding = eventBinding(event);
  const action = Object.keys(bindings).find(action => bindings[action] === binding);
  if (!action || registeredShortcuts[action] === binding || settings.open || voice.open) return;
  event.preventDefault();
  if (!event.repeat) useShortcut(shortcutDefinitions[action].detail);
});
window.addEventListener('desktop-shortcut', event => useShortcut(event.detail));

function useShortcut(direction) {
  if (voice.open || settings.open) return;
  if (direction === 'pause') {
    const running = currentTask();
    if (running) {
      stopTask(running);
      update();
      get('announcement').textContent = 'Timer paused.';
    } else {
      const task = tasks.find(task => !task.done);
      if (task) startTask(task, true);
    }
    return;
  }
  if (!direction) {
    openVoice(true);
    return;
  }
  const active = tasks.filter(task => !task.done);
  if (!active.length) return;
  if (!shortcutOrder || active.some(task => !shortcutOrder.includes(task))) shortcutOrder = active;
  const order = shortcutOrder.filter(task => active.includes(task));
  const index = order.indexOf(currentTask());
  const target = index < 0 ? (direction > 0 ? 0 : order.length - 1) : (index + direction + order.length) % order.length;
  startTask(order[target], true);
  show();
}
voice.onclick = event => {
  if (event.target !== voice) return;
  const bounds = voice.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right ||
      event.clientY < bounds.top || event.clientY > bounds.bottom) voice.close();
};
get('mic').onclick = toggleMic;
get('transcript').oninput = get('bulk-transcript').oninput = () => {
  get('save').disabled = !transcript.value.trim();
};
voice.onclose = () => {
  const task = editingTask;
  editingTask = undefined;
  if (task) findRow(task.id)?.querySelector('.task-text').focus();
  sizeDesktop();
  const session = recognition;
  resetMic();
  session?.abort();
};
taskLink.oninput = () => taskLink.setCustomValidity('');
get('voice-form').onsubmit = event => {
  event.preventDefault();
  const names = (captureCurrent ? [transcript.value] : transcript.value.split(/\n+/)).map(line => line.trim()).filter(Boolean);
  if (!names.length) return;
  const link = webLink(taskLink.value.trim());
  if (taskLink.value.trim() && !link) {
    taskLink.setCustomValidity('Enter an http or https link without a username or password.');
    taskLink.reportValidity();
    return;
  }
  const deadlineAt = deadline.value ? new Date(deadline.value).getTime() : null;
  if (editingTask) {
    editingTask.name = names[0];
    editingTask.link = link || null;
    if (deadline.value !== deadlineInputValue(editingTask.deadlineAt)) editingTask.deadlineAt = deadlineAt;
    update();
    voice.close();
    get('announcement').textContent = 'Task updated.';
    return;
  }
  const added = names.map(name => ({id: crypto.randomUUID(), name, done: false, deadlineAt, link: link || null}));
  const current = currentTask();
  tasks.splice(current ? 1 : 0, 0, ...added);
  if (captureCurrent) startTask(added[0]);
  else update();
  voice.close();
  show();
  get('announcement').textContent = names.length + ' priorities added.';
};

function sizeDesktop() {
  if (!desktop) return;
  const scale = appSizes[preferences.appSize];
  const widget = get('widget');
  const dialog = settings.open ? settings : voice;
  const height = dialog.open ? Math.max(widget.offsetHeight, Math.max(dialog.offsetHeight, dialog.scrollHeight) + 12) : widget.offsetHeight;
  return native('resize_widget', {
    width: Math.round(420 * scale),
    height: Math.ceil((height + 24) * scale),
  });
}

if (desktop) {
  const widget = get('widget');
  let dragPress;
  let dragged = false;
  widget.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    dragged = false;
    if (!widget.querySelector('.glance').getClientRects().length) return;
    clearTimeout(hoverExpandTimer);
    dragPress = {id: event.pointerId, x: event.screenX, y: event.screenY};
    event.target.setPointerCapture(event.pointerId);
  });
  widget.addEventListener('pointermove', event => {
    if (dragPress?.id !== event.pointerId || !(event.buttons & 1)) return;
    if (Math.hypot(event.screenX - dragPress.x, event.screenY - dragPress.y) < 4) return;
    dragPress = undefined;
    dragged = true;
    native('start_widget_drag');
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    widget.addEventListener(type, event => {
      if (dragPress?.id === event.pointerId) dragPress = undefined;
    });
  }
  widget.addEventListener('click', event => {
    if (!dragged || event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, {capture: true});

  document.querySelector('.widget-top').addEventListener('mousedown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    event.preventDefault();
    native('start_widget_drag');
  });
}

window.addEventListener('desktop-window-switch', () => {
  const task = displayedPriority();
  if (preferences.focusSwitch && task) {
    native('show_task_reminder', {title: task.name});
  }
});

window.addEventListener('desktop-focus-switch', () => {
  const task = currentTask();
  if (preferences.focusSwitch && task && !settings.open && !voice.open && !get('widget').classList.contains('closed')) {
    pulseTask(task);
  }
});

async function initialize() {
  await loadTasks();
  render();
  tick();
  setInterval(tick, 1000);
  const initialPin = setPinned(pinned);
  if (desktop) {
    syncBrowserPreference();
    for (const [action, binding] of Object.entries(bindings)) {
      registerShortcut(action, binding).catch(() => false).then(registered => {
        if (!registered) get('shortcut-status').textContent = 'Some shortcuts are only available while Next Up is focused.';
      });
    }
    window.addEventListener('desktop-show', () => show(true));
    const observer = new ResizeObserver(sizeDesktop);
    observer.observe(get('widget'));
    observer.observe(voice);
    observer.observe(settings);
    window.addEventListener('desktop-checkin', () => checkIn());
    Promise.all([initialPin, sizeDesktop()]).then(() => native('show_widget'));
  }
  scheduleCheckIn();
}
void initialize();
