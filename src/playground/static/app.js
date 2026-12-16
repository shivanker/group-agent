const byId = (id) => document.getElementById(id);
const question = byId('question');
const model = byId('model');
const consent = byId('consent');
const picker = byId('picker');
const query = byId('query');
const upload = byId('upload');
const action = byId('generate').querySelector('span');
const pickLabel = byId('pick').querySelector('span');
const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});
const timestamp = (time) => dateFormat.format(new Date(time)) + ' UTC';
const announce = (text) => {
  byId('status').textContent = text;
};

let demo;
let key = '';
let quote;
let files = [];
let searchRequest;
let draftRequest;
let unlockRequest;

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    ...options,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(data?.error || 'The playground is unavailable. Please try again.');
  }
  return data;
}

function messages(search, signal, session = key) {
  const headers = { 'Content-Type': 'application/json' };
  if (!demo) headers['X-Playground-Key'] = session;
  return request('/api/messages', {
    method: 'POST',
    headers,
    body: JSON.stringify({ query: search }),
    signal,
  });
}

function showWorkspace(visible) {
  byId('workspace').hidden = !visible;
  byId('reset').hidden = !visible;
  byId('lock').hidden = !visible || demo;
  byId('unlock').hidden = visible;
}

async function start() {
  byId('reload').hidden = true;
  byId('loading').textContent = 'Loading playground…';
  try {
    const meta = await request('/api/meta');
    demo = meta.demo === true;
    byId('viewer').href = meta.viewerOrigin || 'http://127.0.0.1:' + Number(meta.viewerPort) + '/';
    byId('viewer').hidden = false;
    byId('mode').textContent = demo ? 'Offline demo' : meta.context;
    byId('mode').classList.toggle('live', !demo);
    byId('mode').hidden = false;
    byId('examples').hidden = !demo;
    byId('permission').hidden = demo;
    consent.required = !demo;
    byId('media-label').textContent = meta.media;
    model.replaceChildren(
      ...meta.models.map(
        ({ id, label }) => new Option((id === 'smart' ? 'Smart' : 'Quick') + ' · ' + label, id),
      ),
    );
    reset();
    showWorkspace(demo);
    byId('startup').hidden = true;
  } catch (error) {
    byId('loading').textContent = error.message;
    byId('reload').hidden = false;
  }
}

byId('reload').addEventListener('click', start);
byId('unlock').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (unlockRequest) return;
  const candidate = byId('key').value;
  const button = byId('unlock').querySelector('button');
  byId('key').value = '';
  byId('key-error').textContent = '';
  button.disabled = true;
  button.textContent = 'Unlocking…';
  unlockRequest = new AbortController();
  const { signal } = unlockRequest;
  try {
    // Check access with a read-only request before revealing the live workspace.
    await messages('', signal, candidate);
    if (signal.aborted) return;
    key = candidate;
    showWorkspace(true);
    question.focus();
  } catch (error) {
    if (signal.aborted) return;
    byId('key-error').textContent = error.message;
    byId('key').focus();
  } finally {
    button.disabled = false;
    button.textContent = 'Unlock playground';
    unlockRequest = undefined;
  }
});

function lock() {
  unlockRequest?.abort();
  key = '';
  byId('key').value = '';
  byId('key-error').textContent = '';
  reset();
  if (!demo) showWorkspace(false);
}

byId('lock').addEventListener('click', () => {
  lock();
  byId('key').focus();
});
window.addEventListener('pagehide', lock);

function editing() {
  consent.checked = false;
  byId('run-error').textContent = '';
  if (!byId('result').hidden) byId('draft-title').textContent = 'Previous draft';
}

function updateQuestion() {
  question.setCustomValidity('');
  byId('length').textContent = question.value.length.toLocaleString('en') + ' / 8,000';
  editing();
}

question.addEventListener('input', updateQuestion);
model.addEventListener('change', editing);
byId('change').addEventListener('click', () => model.focus());
for (const example of byId('examples').querySelectorAll('button')) {
  example.addEventListener('click', () => {
    question.value = example.textContent.trim();
    updateQuestion();
    question.focus();
  });
}

function setQuote(message) {
  quote = message;
  byId('quote').hidden = !message;
  byId('quote-time').textContent = message ? timestamp(message.time) : '';
  byId('quote-text').textContent = message ? message.text || 'Media message' : '';
  pickLabel.textContent = message ? 'Change quote' : 'Quote message';
  editing();
}

byId('unquote').addEventListener('click', () => {
  setQuote();
  byId('pick').focus();
  announce('Quote removed.');
});

async function findMessages() {
  searchRequest?.abort();
  searchRequest = new AbortController();
  const { signal } = searchRequest;
  const term = query.value.trim();
  const list = byId('messages');
  const status = byId('search-status');
  list.replaceChildren();
  status.textContent = 'Searching…';
  try {
    const result = await messages(term, signal);
    if (signal.aborted) return;
    for (const message of result.messages) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.append(
        element('span', timestamp(message.time), 'hint'),
        element('span', message.text || 'Media message', 'verbatim'),
      );
      button.addEventListener('click', () => {
        setQuote(message);
        picker.close();
        announce('Message quoted.');
      });
      item.append(button);
      list.append(item);
    }
    status.textContent = result.messages.length
      ? term
        ? 'Search results'
        : 'Recent messages'
      : term
        ? 'No matches. Try another search.'
        : 'No messages yet.';
  } catch (error) {
    if (!signal.aborted) status.textContent = error.message;
  }
}

function clearPicker() {
  searchRequest?.abort();
  query.value = '';
  byId('messages').replaceChildren();
  byId('search-status').textContent = '';
}

byId('pick').addEventListener('click', () => {
  picker.showModal();
  findMessages();
});
byId('close').addEventListener('click', () => picker.close());
picker.addEventListener('close', clearPicker);
byId('search').addEventListener('submit', (event) => {
  event.preventDefault();
  findMessages();
});
byId('recent').addEventListener('click', () => {
  query.value = '';
  findMessages();
  query.focus();
});

function sizeLabel(bytes) {
  return bytes < 1024 * 1024
    ? Math.ceil(bytes / 1024) + ' KiB'
    : (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

function showFiles() {
  const list = byId('files');
  for (const preview of list.querySelectorAll('img,video,audio')) {
    preview.pause?.();
    URL.revokeObjectURL(preview.src);
  }
  list.replaceChildren();
  byId('file-error').textContent = '';
  for (const file of files) {
    const item = document.createElement('li');
    const row = element('div', '', 'row');
    const remove = element('button', 'Remove', 'quiet');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remove ' + file.name);
    remove.addEventListener('click', () => {
      files.splice(files.indexOf(file), 1);
      showFiles();
      byId('attach').focus();
      announce('Attachment removed.');
    });
    row.append(element('bdi', file.name), element('span', sizeLabel(file.size), 'hint'), remove);
    item.append(row);
    const kind = file.type.split('/')[0];
    if (['image', 'audio', 'video'].includes(kind)) {
      const preview = document.createElement(kind === 'image' ? 'img' : kind);
      if (kind === 'image') preview.alt = file.name;
      else {
        preview.controls = true;
        preview.preload = 'metadata';
        preview.setAttribute('aria-label', file.name);
      }
      preview.src = URL.createObjectURL(file);
      item.append(preview);
    }
    list.append(item);
  }
  editing();
}

byId('attach').addEventListener('click', () => upload.click());
upload.addEventListener('change', () => {
  const next = files.concat(Array.from(upload.files));
  upload.value = '';
  const allowed = upload.accept.split(',');
  const error = byId('file-error');
  if (next.length > 4) error.textContent = 'No files added. Choose up to 4 files in total.';
  else if (next.some((file) => !file.size))
    error.textContent = 'No files added. Remove empty files and try again.';
  else if (
    next.some(
      (file) => !allowed.includes(file.name.slice(file.name.lastIndexOf('.')).toLowerCase()),
    )
  )
    error.textContent = 'No files added. Choose a supported image, video or audio file.';
  else if (next.reduce((total, file) => total + file.size, 0) > 20 * 1024 * 1024)
    error.textContent = 'No files added. Together the files must be 20 MiB or less.';
  else {
    files = next;
    showFiles();
    announce(files.length + ' of 4 files attached.');
  }
});

function renderList(id, entries, render, empty) {
  const list = byId(id);
  const count = byId(id + '-count');
  if (count) count.textContent = entries.length;
  list.replaceChildren();
  for (const entry of entries) {
    const item = document.createElement('li');
    item.append(...render(entry));
    list.append(item);
  }
  if (!entries.length) list.append(element('li', empty, 'hint'));
}

function showDraft(data, label) {
  byId('answer').textContent = data.answer;
  byId('used-model').textContent = label;
  byId('cost').textContent = 'Cost · ' + data.cost;
  byId('cost').hidden = !data.cost;
  renderList(
    'citations',
    data.citations,
    (entry) => [element('p', entry)],
    'No citations for this draft.',
  );
  // Keep distinct excerpts, but combine repeated reads of the same passage.
  const evidence = new Map();
  for (const message of data.messages) {
    const id = message.ref + ' ' + message.text;
    const earlier = evidence.get(id);
    if (!earlier) evidence.set(id, message);
    else if (!earlier.source.includes(message.source)) earlier.source += ' · ' + message.source;
  }
  renderList(
    'evidence',
    [...evidence.values()],
    (entry) => [
      element('strong', '[' + entry.ref + '] ' + entry.source),
      element('p', timestamp(entry.time), 'hint'),
      element('p', entry.text, 'verbatim'),
    ],
    'No messages retrieved.',
  );
  renderList(
    'tools',
    data.calls,
    (entry) => [element('code', entry.name), element('p', entry.detail, 'verbatim')],
    'No tools used.',
  );
  renderList(
    'media',
    data.media,
    (entry) => [element('strong', entry.path), element('p', entry.text, 'verbatim')],
    '',
  );
  byId('media-section').hidden = !data.media.length;
  byId('empty').hidden = true;
  byId('result').hidden = false;
  byId('draft-title').textContent = 'Draft reply';
  byId('draft-title').focus();
  announce('Draft ready.');
}

function busy(active) {
  byId('inputs').disabled = active;
  byId('draft').setAttribute('aria-busy', String(active));
  byId('reset').disabled = active;
  byId('change').disabled = active;
  action.textContent = active ? 'Drafting…' : 'Retry draft';
  byId('empty-title').textContent = active
    ? 'Preparing your draft…'
    : 'Your draft will appear here';
}

byId('compose').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (draftRequest || (!demo && (!key || !consent.checked))) return;
  if (!question.value.trim()) {
    question.setCustomValidity('Enter a question.');
    question.reportValidity();
    return;
  }
  const body = new FormData();
  body.append('question', question.value);
  body.append('model', model.value);
  if (quote) body.append('quote', quote.key);
  for (const file of files) body.append('files', file);
  const headers = {};
  if (!demo) {
    headers['X-Playground-Key'] = key;
    body.append('consent', 'yes');
  }
  const label = model.selectedOptions[0].textContent;
  editing();
  busy(true);
  announce('Preparing your draft.');
  draftRequest = new AbortController();
  const { signal } = draftRequest;
  try {
    const data = await request('/api/draft', { method: 'POST', headers, body, signal });
    if (!signal.aborted) showDraft(data, label);
  } catch (error) {
    if (!signal.aborted) {
      byId('run-error').textContent = error.message;
      announce('');
    }
  } finally {
    if (!signal.aborted) {
      draftRequest = undefined;
      busy(false);
    }
  }
});

function reset() {
  draftRequest?.abort();
  draftRequest = undefined;
  busy(false);
  if (picker.open) picker.close();
  clearPicker();
  byId('compose').reset();
  files = [];
  showFiles();
  setQuote();
  updateQuestion();
  action.textContent = 'Generate draft';
  byId('draft-title').textContent = 'Draft reply';
  byId('empty').hidden = false;
  byId('result').hidden = true;
  byId('cost').hidden = true;
  for (const id of ['answer', 'cost', 'used-model', 'citations', 'evidence', 'tools', 'media'])
    byId(id).replaceChildren();
  for (const details of byId('result').querySelectorAll('details'))
    details.open = details.id === 'media-section' || details.contains(byId('evidence'));
  announce('');
}

byId('reset').addEventListener('click', () => {
  reset();
  question.focus();
  announce('Playground reset.');
});

start();
