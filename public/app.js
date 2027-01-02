/**
 * @typedef {{key: string, type: 'photo'|'video', size: number, taken: string, width?: number,
 *   height?: number, duration?: number, thumb: boolean, view: boolean, tags: string[]}} ApiItem
 * @typedef {ApiItem & {time: number, day: string}} Item
 */

/** @template {HTMLElement} [T=HTMLElement] @param {string} id */
const $ = (id) => /** @type {T} */ (document.getElementById(id));
const loginForm = /** @type {HTMLFormElement} */ ($('login'));
const viewer = /** @type {HTMLDialogElement} */ ($('viewer'));
const months = /** @type {HTMLSelectElement} */ ($('months'));
const previous = /** @type {HTMLButtonElement} */ ($('previous'));
const next = /** @type {HTMLButtonElement} */ ($('next'));
const sort = /** @type {HTMLSelectElement} */ ($('sort'));
const stage = $('stage');
const tagger = /** @type {HTMLDialogElement} */ ($('tagger'));
const newTag = /** @type {HTMLInputElement} */ ($('new-tag'));

/** @type {Item[]} */ let all = [];
/** @type {Item[]} */ let shown = [];
let filter = 'all';
/** Files need all of these to show. @type {Set<string>} */ const wantedTags = new Set();
let selecting = false;
/** Always among the files shown. @type {Set<Item>} */ let selected = new Set();
let current = 0;
/** Lets a video load without the login cookie, which iPhones sometimes leave out. */
let mediaToken = '';
let mayEdit = false;

/** @param {string} kind @param {Item} item */
const mediaUrl = (kind, item) => `/media/${kind}/${item.key.split('/').map(encodeURIComponent).join('/')}`;
/** @param {string} key */
const baseName = (key) => key.slice(key.lastIndexOf('/') + 1);

// --- Dates. A time without "Z" is shown as it was where it was taken.

/** @param {string} taken */
const wallTime = (taken) => {
  if (!taken.endsWith('Z')) return new Date(taken.slice(0, 19) + 'Z');
  const d = new Date(taken);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000);
};
/** @param {Intl.DateTimeFormatOptions} options */
const format = (options) => new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' });
const dayFormat = format({ weekday: 'short', day: 'numeric' });
const monthFormat = format({ month: 'long', year: 'numeric' });
const shortMonthFormat = format({ month: 'short', year: 'numeric' });
const fullFormat = format({ dateStyle: 'medium', timeStyle: 'short' });

/** @param {number} s */
const clock = (s) => {
  const parts = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60];
  if (!parts[0]) parts.shift();
  return parts.map((n, i) => (i ? String(n).padStart(2, '0') : n)).join(':');
};

/** @param {number} bytes */
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

// --- Library

const byName = new Intl.Collator(undefined, { numeric: true });
/** Each in ascending order. @type {Record<string, (a: Item, b: Item) => number>} */
const orders = {
  date: (a, b) => (a.day === b.day ? a.time - b.time : a.day < b.day ? -1 : 1),
  size: (a, b) => a.size - b.size,
  name: (a, b) => byName.compare(baseName(a.key), baseName(b.key)),
};

async function load() {
  const response = await fetch('/api/items').catch(() => null);
  const signedOut = response?.status === 401;
  loginForm.hidden = !signedOut;
  $('library').hidden = signedOut;
  if (signedOut) return;
  if (!response?.ok) {
    const problem = response && (await response.json().catch(() => null));
    $('message').textContent = problem?.error ?? 'Could not load the library. Check your connection and reload.';
    return;
  }
  const library = /** @type {{items: ApiItem[], mediaToken: string, download: boolean, edit: boolean}} */ (await response.json());
  mediaToken = library.mediaToken;
  mayEdit = library.edit;
  $('download').hidden = !library.download;
  all = library.items
    .map((item) => ({ ...item, time: Date.parse(item.taken), day: wallTime(item.taken).toISOString().slice(0, 10) }));
  renderTags();
  render();
}

const allTags = () => [...new Set(all.flatMap((item) => item.tags))].sort(byName.compare);

function renderTags() {
  const tags = allTags();
  for (const tag of wantedTags) if (!tags.includes(tag)) wantedTags.delete(tag);
  $('tag-bar').hidden = !mayEdit && !tags.length;
  $('tag-filters').replaceChildren(...tags.map((tag) => {
    const chip = document.createElement('button');
    chip.textContent = tag;
    chip.setAttribute('aria-pressed', String(wantedTags.has(tag)));
    chip.onclick = () => {
      if (!wantedTags.delete(tag)) wantedTags.add(tag);
      chip.setAttribute('aria-pressed', String(wantedTags.has(tag)));
      render();
      scrollTo(0, 0);
    };
    return chip;
  }));
}

function render() {
  const [order, direction] = sort.value.split(' ');
  const byDate = order === 'date';
  const sign = direction === 'asc' ? 1 : -1;
  shown = all.filter((item) => (filter === 'all' || item.type === filter) && [...wantedTags].every((tag) => item.tags.includes(tag)))
    .sort((a, b) => sign * orders[order](a, b));
  $('message').textContent = shown.length ? '' : all.length ? 'Nothing matches.' : 'Nothing here yet.';
  months.hidden = !shown.length || !byDate;

  const grid = $('grid');
  const rowHeight = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row'));
  /** @type {HTMLElement[]} */ const sections = [];
  /** @type {HTMLOptionElement[]} */ const options = [];
  for (let start = 0, end; start < shown.length; start = end) {
    const month = shown[start].day.slice(0, 7);
    end = start;
    let width = 0;
    const row = document.createElement('div');
    row.className = 'row';
    for (; end < shown.length && (!byDate || shown[end].day.startsWith(month)); end++) {
      const { tile, ratio } = makeTile(shown[end], end);
      width += ratio * rowHeight;
      row.append(tile);
    }
    const section = document.createElement('section');
    if (byDate) {
      section.id = month;
      const heading = document.createElement('h2');
      heading.textContent = monthFormat.format(new Date(month));
      section.append(heading);
    }
    section.append(row);
    // An estimate for months that are off screen, so the scrollbar behaves.
    section.style.containIntrinsicSize = `auto ${Math.ceil(width / innerWidth) * rowHeight + 50}px`;
    sections.push(section);
    options.push(new Option(shortMonthFormat.format(new Date(month)), month));
  }
  grid.replaceChildren(...sections);
  months.replaceChildren(...options);
  // What is out of sight must not be tagged by surprise.
  selected = new Set(shown.filter((item) => selected.has(item)));
  showSelection();
}

/** @param {Item} item @param {number} position */
function makeTile(item, position) {
  const ratio = Math.min(2.5, Math.max(0.5, item.width && item.height ? item.width / item.height : 1));
  const tile = document.createElement('button');
  tile.className = 'tile';
  tile.style.flex = `${ratio} 1 calc(var(--row) * ${ratio})`;
  tile.dataset.position = String(position);
  tile.setAttribute('aria-label', `${item.type === 'video' ? 'Video' : 'Photo'}, ${fullFormat.format(wallTime(item.taken))}`);

  const showName = () => {
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = baseName(item.key);
    tile.prepend(name);
  };
  if (item.thumb || item.type === 'photo') {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.onerror = () => { img.remove(); showName(); };
    img.src = mediaUrl(item.thumb ? 'thumb' : 'original', item);
    tile.append(img);
  } else {
    showName();
  }
  const [order] = sort.value.split(' ');
  const label = order === 'size' ? megabytes(item.size)
    : order === 'name' ? (item.thumb ? baseName(item.key) : '')
    : item.day !== shown[position - 1]?.day ? dayFormat.format(new Date(item.day)) : '';
  if (label) {
    const corner = document.createElement('span');
    corner.className = 'day';
    corner.textContent = label;
    tile.append(corner);
  }
  if (item.type === 'video') {
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = item.duration === undefined ? '▶' : `▶ ${clock(item.duration)}`;
    tile.append(time);
  }
  return { tile, ratio };
}

// --- Selecting and tagging

/** The last file tapped, where a Shift-click range starts. @type {Item | undefined} */ let anchor;

function showSelection() {
  $('main-bar').hidden = selecting;
  $('select').hidden = selecting || !mayEdit;
  $('select-bar').hidden = !selecting;
  $('grid').classList.toggle('selecting', selecting);
  for (const tile of /** @type {NodeListOf<HTMLElement>} */ ($('grid').querySelectorAll('.tile'))) {
    if (selecting) tile.setAttribute('aria-pressed', String(selected.has(shown[Number(tile.dataset.position)])));
    else tile.removeAttribute('aria-pressed');
  }
  $('select-count').textContent = `${selected.size} selected`;
  $('select-all').textContent = shown.length && selected.size === shown.length ? 'Select none' : 'Select all';
  /** @type {HTMLButtonElement} */ ($('edit-tags')).disabled = !selected.size;
}

/** @param {boolean} on */
function setSelecting(on) {
  selecting = on;
  selected.clear();
  anchor = undefined;
  showSelection();
}

/** @param {number} position @param {boolean} range */
function select(position, range) {
  const item = shown[position];
  const from = range && anchor ? shown.indexOf(anchor) : -1;
  if (from >= 0) {
    for (const each of shown.slice(Math.min(from, position), Math.max(from, position) + 1)) selected.add(each);
  } else if (!selected.delete(item)) {
    selected.add(item);
  }
  anchor = item;
  showSelection();
}

$('select').onclick = () => setSelecting(true);
$('select-end').onclick = () => setSelecting(false);
$('select-all').onclick = () => {
  selected = new Set(selected.size === shown.length ? [] : shown);
  showSelection();
};
addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && selecting && !tagger.open) setSelecting(false);
});

/** @param {string} tag @param {'all' | 'some' | 'none'} had How many of the selected files have it. */
function addTagRow(tag, had) {
  const [label, box] = [document.createElement('label'), document.createElement('input')];
  box.type = 'checkbox';
  box.value = tag;
  box.dataset.had = had;
  box.checked = had === 'all';
  box.indeterminate = had === 'some';
  label.append(box, tag);
  $('tagger-list').append(label);
  return box;
}
const tagBoxes = () => /** @type {HTMLInputElement[]} */ ([...$('tagger-list').querySelectorAll('input')]);

$('edit-tags').onclick = () => {
  $('tagger-title').textContent = `Tags for ${selected.size} ${selected.size === 1 ? 'file' : 'files'}`;
  $('tagger-error').textContent = '';
  newTag.value = '';
  $('tagger-list').replaceChildren();
  for (const tag of allTags()) {
    const count = [...selected].filter((item) => item.tags.includes(tag)).length;
    addTagRow(tag, count === selected.size ? 'all' : count ? 'some' : 'none');
  }
  tagger.showModal();
};

/** Ticks the tag typed in the field, reusing one that differs only in upper and lower case. */
function takeNewTag() {
  const tag = newTag.value.normalize('NFC').replace(/\s+/g, ' ').trim();
  newTag.value = '';
  if (!tag) return;
  const box = tagBoxes().find((b) => b.value.toLowerCase() === tag.toLowerCase()) ?? addTagRow(tag, 'none');
  box.indeterminate = false;
  box.checked = true;
  box.scrollIntoView({ block: 'nearest' });
}

$('tagger-cancel').onclick = () => tagger.close();
tagger.addEventListener('submit', async (event) => {
  event.preventDefault();
  const typed = newTag.value.trim();
  takeNewTag();
  if (event.submitter?.id === 'add-tag') {
    if (!typed) newTag.focus();
    return;
  }
  const add = tagBoxes().filter((b) => b.checked && b.dataset.had !== 'all').map((b) => b.value);
  const remove = tagBoxes().filter((b) => !b.checked && !b.indeterminate && b.dataset.had !== 'none').map((b) => b.value);
  if (!add.length && !remove.length) return tagger.close();

  const items = [...selected];
  const save = /** @type {HTMLButtonElement} */ ($('tagger-save'));
  save.disabled = true;
  $('tagger-error').textContent = '';
  const response = await fetch('/api/tags', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keys: items.map((item) => item.key), add, remove }),
  }).catch(() => null);
  save.disabled = false;
  if (!response?.ok) {
    $('tagger-error').textContent = (await response?.json().catch(() => null))?.error ?? 'Could not save. Check your connection and try again.';
    return;
  }
  for (const item of items) item.tags = [...new Set(item.tags.filter((tag) => !remove.includes(tag)).concat(add))].sort();
  tagger.close();
  setSelecting(false);
  const filtered = wantedTags.size;
  renderTags();
  if (filtered) render();
});

// --- Viewer

/** @param {number} position */
function show(position) {
  const item = shown[position];
  if (!item) return;
  current = position;
  clearStage();
  const url = mediaUrl(item.view ? 'view' : 'original', item) + (item.type === 'video' ? `?token=${mediaToken}` : '');
  /** @type {HTMLVideoElement | HTMLImageElement} */ let media;
  if (item.type === 'video') {
    media = document.createElement('video');
    media.controls = true;
    media.autoplay = true;
    media.playsInline = true;
    if (item.thumb) media.poster = mediaUrl('thumb', item);
  } else {
    media = document.createElement('img');
    media.alt = baseName(item.key);
    if (item.thumb) media.style.background = `url("${mediaUrl('thumb', item)}") center / contain no-repeat`;
    media.onload = () => { media.style.background = ''; };
  }
  let retried = false;
  media.onerror = async () => {
    if (!retried && !item.view && /\.mov$/i.test(item.key)) {
      retried = true;
      media.src = `${url}&as-mp4`;
      return;
    }
    const reason = media instanceof HTMLVideoElement && media.error ? `${media.error.code} ${media.error.message}` : 'none given';
    const note = document.createElement('p');
    note.textContent = 'Could not show this file.';
    stage.replaceChildren(note);
    // Tells a server problem from a format that this browser cannot show.
    const check = await fetch(url, { headers: { range: 'bytes=0-1' }, cache: 'no-store' }).catch(() => null);
    note.textContent = check?.ok
      ? `This browser could not play or show this file.${$('download').hidden ? '' : ' Download it, or run prepare-media and upload again.'}`
      : check?.status === 401 ? 'You are signed out. Reload the page.' : 'The server could not send this file.';
    const details = document.createElement('small');
    details.textContent = `Browser: ${reason} · Server: ${check ? `${check.status} ${check.headers.get('content-range') ?? ''} ${check.headers.get('content-type')}` : 'no answer'}`;
    note.append(document.createElement('br'), details);
  };
  media.src = url;
  stage.append(media);

  const [date, name] = [document.createElement('div'), document.createElement('div')];
  date.textContent = fullFormat.format(wallTime(item.taken));
  name.textContent = `${baseName(item.key)} · ${megabytes(item.size)}`;
  const tags = document.createElement('div');
  tags.textContent = item.tags.map((tag) => `#${tag}`).join(' ');
  $('caption').replaceChildren(date, name, ...(item.tags.length ? [tags] : []));
  /** @type {HTMLAnchorElement} */ ($('download')).href = mediaUrl('original', item) + '?download';
  previous.disabled = position === 0;
  next.disabled = position === shown.length - 1;

  for (const near of [shown[position + 1], shown[position - 1]]) {
    if (near?.type === 'photo') new Image().src = mediaUrl(near.view ? 'view' : 'original', near);
  }
}

function clearStage() {
  // Dropping the source stops the browser from downloading the rest of a video.
  const video = stage.querySelector('video');
  if (video) {
    video.onerror = null;
    video.removeAttribute('src');
    video.load();
  }
  stage.replaceChildren();
  stage.style.transform = '';
}

/** @param {number} position */
function openViewer(position) {
  // A history entry lets the phone's back gesture close the viewer.
  history.pushState({ viewer: true }, '');
  viewer.showModal();
  show(position);
}
const closeViewer = () => history.back();

addEventListener('popstate', () => {
  if (!viewer.open) return;
  clearStage();
  viewer.close();
  const tile = /** @type {HTMLElement | null} */ (document.querySelector(`[data-position="${current}"]`));
  tile?.focus({ preventScroll: true });
  tile?.scrollIntoView({ block: 'nearest' });
});
viewer.addEventListener('cancel', (event) => { event.preventDefault(); closeViewer(); });
$('close').onclick = closeViewer;
previous.onclick = () => show(current - 1);
next.onclick = () => show(current + 1);
viewer.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLVideoElement) return;
  if (event.key === 'ArrowLeft') show(current - 1);
  if (event.key === 'ArrowRight') show(current + 1);
});

/** @type {{x: number, y: number} | null} */ let touch = null;
stage.addEventListener('touchstart', (event) => {
  const { clientX: x, clientY: y } = event.touches[0];
  const video = stage.querySelector('video');
  // The bottom of a video is its seek bar; a zoomed page pans instead of swiping.
  const onControls = video && y > video.getBoundingClientRect().bottom - 90;
  touch = event.touches.length > 1 || onControls || (visualViewport?.scale ?? 1) > 1.01 ? null : { x, y };
}, { passive: true });
stage.addEventListener('touchmove', (event) => {
  if (!touch) return;
  if (event.touches.length > 1) { touch = null; stage.style.transform = ''; return; }
  const dx = event.touches[0].clientX - touch.x;
  const dy = event.touches[0].clientY - touch.y;
  stage.style.transform = Math.abs(dx) > Math.abs(dy) ? `translateX(${dx}px)` : `translateY(${Math.max(0, dy)}px)`;
}, { passive: true });
stage.addEventListener('touchend', (event) => {
  if (!touch) return;
  const dx = event.changedTouches[0].clientX - touch.x;
  const dy = event.changedTouches[0].clientY - touch.y;
  touch = null;
  stage.style.transform = '';
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) show(current + (dx < 0 ? 1 : -1));
  else if (dy > 90) closeViewer();
});
stage.addEventListener('touchcancel', () => { touch = null; stage.style.transform = ''; });

// --- Controls

$('grid').addEventListener('click', (event) => {
  const tile = /** @type {HTMLElement} */ (event.target).closest('.tile');
  if (!(tile instanceof HTMLElement)) return;
  const position = Number(tile.dataset.position);
  if (selecting) select(position, event.shiftKey);
  else openViewer(position);
});
$('filters').addEventListener('click', (event) => {
  const chosen = /** @type {HTMLElement} */ (event.target).closest('button')?.dataset.filter;
  if (!chosen) return;
  filter = chosen;
  for (const b of $('filters').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.filter === filter));
  render();
  scrollTo(0, 0);
});
sort.onchange = () => {
  render();
  scrollTo(0, 0);
};
months.onchange = () => $(months.value).scrollIntoView();
$('logout').onclick = async () => {
  await fetch('/api/logout', { method: 'POST' });
  location.reload();
};
loginForm.onsubmit = async (event) => {
  event.preventDefault();
  const error = $('login-error');
  error.textContent = '';
  const response = await fetch('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: new FormData(loginForm).get('password') }),
  }).catch(() => null);
  if (response?.ok) {
    loginForm.reset();
    await load();
  } else {
    error.textContent = (await response?.json().catch(() => null))?.error ?? 'Could not sign in. Try again.';
  }
};

// A reload while the viewer was open leaves its history entry behind.
if (history.state?.viewer) history.replaceState(null, '');
load();
