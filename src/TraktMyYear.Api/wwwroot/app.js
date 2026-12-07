const $ = selector => document.querySelector(selector);
const currentYear = new Date().getFullYear();
const yearInput = $('#year');
const exportButtons = [...document.querySelectorAll('[data-export-format][data-export-type]')];
const downloadStatus = $('#downloadStatus');
const collectionStatus = $('#collectionStatus');
const tableContainer = $('#tableContainer');
const globalError = $('#globalError');
const tabButtons = [...document.querySelectorAll('[role="tab"]')];

const PAGE_SIZE = 100;
let connected = false;
let accountName = null;
let csrfToken = null;
let loadedYear = null;
let loadedShowMetadata = true;
let activeType = 'movie';
let viewVersion = 0;
let sessionVersion = 0;
let overviewData = null;
let overviewController = null;
let refreshController = null;
let refreshFailed = false;
let connectionChecking = false;
let renderedCollection = null;
let renderedCount = 0;
const downloadControllers = new Set();
const collections = {
  movie: createCollectionState(),
  show: createCollectionState()
};

function createCollectionState() {
  return {
    items: [],
    ids: new Set(),
    sort: null,
    totalCount: null,
    generatedAt: null,
    pageSize: null,
    nextPage: 1,
    loading: false,
    complete: false,
    error: null,
    controller: null,
    restartRequired: false
  };
}

function invalidateCollections() {
  for (const type of ['movie', 'show']) {
    collections[type].controller?.abort();
    collections[type] = createCollectionState();
  }
}

function clearPrivateData() {
  viewVersion++;
  sessionVersion++;
  overviewController?.abort();
  overviewController = null;
  refreshController?.abort();
  refreshController = null;
  refreshFailed = false;
  for (const controller of downloadControllers) controller.abort();
  downloadControllers.clear();
  invalidateCollections();
  updateActivity();
  csrfToken = null;
  connected = false;
  accountName = null;
  loadedYear = null;
  loadedShowMetadata = true;
  $('#includeShowMetadata').checked = true;
  overviewData = null;
  yearInput.value = String(currentYear);
  $('#page-title').textContent = `${currentYear}, watched.`;
  $('#watchedCount').textContent = '—';
  $('#ratedCount').textContent = '—';
  $('#dataLoaded').textContent = '—';
  $('#dataLoaded').removeAttribute('datetime');
  $('#dataLoaded').removeAttribute('title');
  $('#dataLoaded').removeAttribute('aria-label');
  $('#refresh').disabled = true;
  $('#loadYear').disabled = true;
  $('#topTitles').disabled = true;
  downloadStatus.textContent = '';
  updateDownloadButtons();
  $('#collectionStatus').textContent = 'Connect Trakt to load your year.';
  $('#listMeta').hidden = false;
  $('#collectionError').hidden = true;
  $('#collectionError').textContent = '';
  $('#retry').hidden = true;
  $('#topDialog').close();
  $('#topContent').replaceChildren();
  $('#topTitle').textContent = 'Top rated';
  renderedCollection = null;
  renderedCount = 0;
  tableContainer.innerHTML = '<p class="empty-state">Connect Trakt, then choose a year and press Load year.</p>';
  globalError.hidden = true;
  globalError.textContent = '';
  $('#connect').hidden = false;
  $('#disconnect').hidden = true;
  $('#connection').textContent = 'Trakt not connected';
  $('#connection').className = 'connection error';
}

function expireSession() {
  clearPrivateData();
  $('#connection').textContent = 'Session expired. Connect Trakt again.';
}

async function fetchResponse(path, options = {}) {
  const requestedSession = sessionVersion;
  try {
    const headers = { Accept: 'application/json', ...options.headers };
    if (options.method && options.method !== 'GET' && csrfToken) {
      headers['X-CSRF-TOKEN'] = csrfToken;
    }

    const response = await fetch(path, {
      credentials: 'same-origin',
      ...options,
      headers
    });

    if (response.status === 401 && requestedSession === sessionVersion) {
      expireSession();
    }
    return response;
  } catch (exception) {
    if (exception instanceof TypeError) {
      throw new Error('Could not reach the server. Check your connection and try again.');
    }
    throw exception;
  }
}

async function responseError(response) {
  const messages = {
    401: 'Session expired. Connect Trakt again.',
    403: 'This request is not allowed. Reconnect Trakt and try again.',
    404: 'The requested endpoint was not found. Check the app address and try again.',
    429: 'Trakt is limiting requests. Wait a few minutes, then press Load year again. You can uncheck Extra show posters and synopses to reduce requests.'
  };
  const fallback = messages[response.status]
    || (response.status >= 500
      ? `The server could not retrieve your Trakt data (${response.status}). Trakt or the connection may be temporarily unavailable. Wait a few minutes and try again.`
      : `Request failed (${response.status}). Try again.`);
  if (!(response.headers.get('Content-Type') || '').includes('json')) return fallback;

  let problem;
  try {
    problem = JSON.parse(await response.text());
  } catch (exception) {
    if (exception instanceof SyntaxError) return fallback;
    throw exception;
  }
  for (const message of [problem?.detail, problem?.title]) {
    if (typeof message === 'string' && message.trim() && !/<[^>]*>/.test(message)) {
      return message.trim();
    }
  }
  return fallback;
}

async function api(path, options = {}) {
  const response = await fetchResponse(path, options);
  if (!response.ok) throw new Error(await responseError(response));
  const body = await response.text();
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch (exception) {
    if (!(exception instanceof SyntaxError)) throw exception;
    throw new Error('The server returned an invalid response.');
  }
}

function selectedSort(type) {
  return $(`#${type}Sort`).value;
}

function queryForSort(sortValue) {
  const [sort, direction] = sortValue.split(',');
  return `sort=${encodeURIComponent(sort)}&direction=${encodeURIComponent(direction)}`;
}

function renderOverview() {
  const state = collections[activeType];
  $('#watchedCount').textContent = state.complete ? state.items.filter(item => item.watchedAt != null).length.toLocaleString() : '—';
  $('#ratedCount').textContent = state.complete ? state.items.filter(item => item.ratedAt != null).length.toLocaleString() : '—';
  const generatedAt = state.generatedAt ?? overviewData?.generatedAt;
  const loadedDate = $('#dataLoaded');
  if (generatedAt) {
    const timestamp = new Date(generatedAt);
    loadedDate.textContent = timestamp.toLocaleString();
    loadedDate.dateTime = generatedAt;
    loadedDate.title = loadedDate.textContent;
    loadedDate.setAttribute('aria-label', loadedDate.title);
  } else {
    loadedDate.textContent = '—';
    for (const attribute of ['datetime', 'title', 'aria-label']) loadedDate.removeAttribute(attribute);
  }
}

function setOverview(overview) {
  if (!overview || overview.year !== loadedYear
      || !Number.isInteger(overview.movieCount) || !Number.isInteger(overview.showCount)
      || typeof overview.generatedAt !== 'string' || Number.isNaN(Date.parse(overview.generatedAt))) {
    throw new Error('The server returned an invalid year overview.');
  }
  overviewData = overview;
  renderOverview();
}

function setActiveTab(type) {
  activeType = type;
  for (const button of tabButtons) {
    const selected = button.dataset.type === type;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }

  const label = type === 'movie' ? 'Movies' : 'Shows';
  $('#collectionTitle').textContent = label;
  $('#collectionPanel').setAttribute('aria-labelledby', type === 'movie' ? 'movieTab' : 'showTab');
  $('#movieSort').hidden = type !== 'movie';
  $('#showSort').hidden = type !== 'show';
  $('label[for="movieSort"]').hidden = type !== 'movie';
  $('label[for="showSort"]').hidden = type !== 'show';
  renderOverview();
  updateDownloadButtons();
  showCollection(type);
  if (connected && loadedYear !== null) {
    void loadCollection(type);
  }
}

function showCollection(type) {
  const state = collections[type];
  if (renderedCollection !== state) {
    tableContainer.replaceChildren();
    renderedCollection = state;
    renderedCount = 0;
  }
  $('#collectionError').hidden = !state.error;
  $('#collectionError').textContent = state.error || '';
  if (state.error) $('#collectionError').scrollIntoView?.({ block: 'nearest' });
  $('#retry').hidden = !state.error;

  if (state.items.length > 0) {
    appendItems(state.items.slice(renderedCount));
    renderedCount = state.items.length;
  } else {
    const message = state.complete ? 'No titles in this collection.'
      : state.loading ? 'Loading your collection…'
      : connected ? 'No titles loaded yet.' : 'Connect Trakt to load your year.';
    tableContainer.innerHTML = `<p class="empty-state">${message}</p>`;
  }

  $('#collectionPanel').setAttribute('aria-busy', String(state.loading));
  renderOverview();
  updateCollectionStatus(type);
}

function ensureTable() {
  if ($('#titleTable')) return;
  const isShow = activeType === 'show';
  tableContainer.innerHTML = `
    <table id="titleTable"${isShow ? ' class="shows-table"' : ''}>
      <thead><tr><th scope="col">Title</th><th scope="col">Rating</th>${isShow ? '<th scope="col" title="Episode watch events in the selected year, including rewatches">Episodes watched</th>' : ''}<th scope="col">Watched</th></tr></thead>
      <tbody></tbody>
    </table>`;
}

function renderRow(item) {
  const title = escapeHtml(item.title);
  const titleCell = item.traktUrl
    ? `<a class="title-link" href="${safeUrl(item.traktUrl)}" target="_blank" rel="noopener noreferrer">${title}</a>`
    : title;
  const rating = item.personalRating == null ? '—' : escapeHtml(String(item.personalRating));
  const watched = item.watchedAt ? escapeHtml(new Date(item.watchedAt).toLocaleDateString()) : '—';
  const episodes = item.episodesWatched == null ? '—' : escapeHtml(String(item.episodesWatched));
  const episodeCell = activeType === 'show' ? `<td class="episode-count">${episodes}</td>` : '';
  return `<tr><td>${titleCell}</td><td class="rating">${rating}</td>${episodeCell}<td>${watched}</td></tr>`;
}

function appendItems(items) {
  if (items.length === 0 && !$('#titleTable')) {
    tableContainer.innerHTML = '<p class="empty-state">No titles in this collection.</p>';
    return;
  }
  ensureTable();
  $('#titleTable tbody').insertAdjacentHTML('beforeend', items.map(renderRow).join(''));
}

function escapeHtml(value) {
  const node = document.createElement('span');
  node.textContent = value;
  return node.innerHTML;
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'trakt.tv' ? url.href : '#';
  } catch {
    return '#';
  }
}

function updateCollectionStatus(type) {
  updateActivity();
  const state = collections[type];
  if (refreshController) {
    collectionStatus.textContent = 'Refreshing…';
  } else if (state.loading) {
    collectionStatus.textContent = state.totalCount === null
      ? 'Loading the collection…'
      : `Loaded ${state.items.length.toLocaleString()} of ${state.totalCount.toLocaleString()} ${type === 'movie' ? 'movies' : 'shows'}…`;
  } else if (state.error) {
    collectionStatus.textContent = state.totalCount === null
      ? 'The collection could not be loaded.'
      : `Incomplete · ${state.items.length.toLocaleString()} of ${state.totalCount.toLocaleString()} ${type === 'movie' ? 'movies' : 'shows'} loaded.`;
  } else if (state.complete) {
    collectionStatus.textContent = '';
  } else if (loadedYear !== null) {
    collectionStatus.textContent = 'Ready to load.';
  } else {
    collectionStatus.textContent = connected ? 'Choose a year and press Load year.' : 'Connect Trakt to load your year.';
  }
  if (refreshFailed) {
    collectionStatus.textContent += `${collectionStatus.textContent ? ' · ' : ''}Refresh failed; showing previous data.`;
  }

  $('#retry').hidden = !state.error;
  $('#retry').disabled = state.loading;
  $('#listMeta').hidden = !collectionStatus.textContent && !state.error;
}

function validatePage(result, page, state) {
  state.restartRequired = true;
  if (!result || result.year !== loadedYear || result.page !== page
      || !Number.isInteger(result.pageSize) || result.pageSize < 1 || result.pageSize > PAGE_SIZE
      || !Number.isInteger(result.totalCount) || result.totalCount < 0
      || !Array.isArray(result.items) || typeof result.generatedAt !== 'string'
      || Number.isNaN(Date.parse(result.generatedAt))) {
    throw new Error('The server returned inconsistent pagination data. Retry loading this collection.');
  }
  if (state.totalCount !== null && (state.totalCount !== result.totalCount || state.generatedAt !== result.generatedAt)) {
    throw new Error('The collection changed while it was loading. Retry to load a consistent snapshot.');
  }

  if (state.pageSize !== null && state.pageSize !== result.pageSize) {
    throw new Error('The collection page size changed while loading. Retry to load a consistent snapshot.');
  }
  const expectedItems = Math.min(result.pageSize, Math.max(0, result.totalCount - ((page - 1) * result.pageSize)));
  if (result.items.length !== expectedItems) {
    throw new Error('The server returned an incomplete page. Retry loading this collection.');
  }

  const pageIds = new Set();
  for (const item of result.items) {
    if (!Number.isInteger(item.traktId) || state.ids.has(item.traktId) || pageIds.has(item.traktId)) {
      throw new Error('The server returned duplicate or invalid titles. Retry loading this collection.');
    }
    pageIds.add(item.traktId);
  }
  state.totalCount = result.totalCount;
  state.generatedAt = result.generatedAt;
  state.pageSize = result.pageSize;
  state.restartRequired = false;
}

function collectionPath(type, page, sortValue) {
  const plural = type === 'movie' ? 'movies' : 'shows';
  return reviewPath(`/api/v1/year-reviews/${loadedYear}/${plural}?page=${page}&pageSize=${PAGE_SIZE}&${queryForSort(sortValue)}`);
}

function reviewPath(path, includeShowMetadata = loadedShowMetadata) {
  return `${path}${path.includes('?') ? '&' : '?'}includeShowMetadata=${includeShowMetadata}`;
}

async function loadCollection(type, retry = false) {
  if (!connected || loadedYear === null || overviewData === null) return;
  let state = collections[type];
  const sortValue = selectedSort(type);
  if (state.sort !== sortValue || (retry && state.restartRequired)) {
    state.controller?.abort();
    collections[type] = createCollectionState();
    collections[type].sort = sortValue;
    state = collections[type];
  }
  if (state.loading || state.complete) {
    if (activeType === type) showCollection(type);
    return;
  }
  if (state.error && !retry) {
    if (activeType === type) showCollection(type);
    return;
  }

  const version = viewVersion;
  const controller = new AbortController();
  state.controller = controller;
  state.loading = true;
  state.error = null;
  if (activeType === type) {
    showCollection(type);
  }

  try {
    while (!state.complete) {
      const page = state.nextPage;
      const result = await api(collectionPath(type, page, sortValue), { signal: controller.signal });
      if (controller.signal.aborted || version !== viewVersion || collections[type] !== state || !connected) return;
      validatePage(result, page, state);

      for (const item of result.items) {
        state.ids.add(item.traktId);
      }
      state.items.push(...result.items);
      state.nextPage++;
      state.complete = state.items.length === state.totalCount;

      if (activeType === type) {
        showCollection(type);
      }

      if (!state.complete && result.items.length === 0) {
        throw new Error('The server returned an empty page before the collection was complete.');
      }
    }
  } catch (exception) {
    if (exception.name === 'AbortError' || version !== viewVersion || collections[type] !== state) return;
    state.error = exception.message;
  } finally {
    if (!controller.signal.aborted && version === viewVersion && collections[type] === state) {
      state.loading = false;
      state.controller = null;
      if (activeType === type) showCollection(type);
    }
  }
}

async function loadYear() {
  if (!connected) return;
  const value = Number(yearInput.value);
  if (!Number.isInteger(value) || value < 1900 || value > 2100) {
    showGlobalError('Enter a calendar year between 1900 and 2100.');
    yearInput.focus();
    return;
  }

  viewVersion++;
  overviewController?.abort();
  refreshController?.abort();
  refreshController = null;
  refreshFailed = false;
  invalidateCollections();
  const version = viewVersion;
  loadedYear = value;
  loadedShowMetadata = $('#includeShowMetadata').checked;
  globalError.hidden = true;
  $('#page-title').textContent = `${loadedYear}, watched.`;
  overviewData = null;
  renderOverview();
  $('#topTitles').disabled = true;
  $('#refresh').disabled = true;
  collections[activeType].sort = selectedSort(activeType);
  tableContainer.innerHTML = '<p class="empty-state">Loading your year…</p>';
  collectionStatus.textContent = 'Loading your year…';
  updateDownloadButtons();

  const controller = new AbortController();
  overviewController = controller;
  updateActivity();
  try {
    const overview = await api(reviewPath(`/api/v1/year-reviews/${loadedYear}`), { signal: controller.signal });
    if (version !== viewVersion || !connected) return;
    setOverview(overview);
    updateDownloadButtons();
    $('#refresh').disabled = false;
    $('#topTitles').disabled = false;
    await loadCollection(activeType);
  } catch (exception) {
    if (exception.name === 'AbortError' || version !== viewVersion) return;
    showGlobalError(`Could not load ${value}: ${exception.message}`);
    collectionStatus.textContent = 'The year could not be loaded.';
    tableContainer.innerHTML = '<p class="empty-state">No results loaded. Follow the error guidance above, then press Load year to try again.</p>';
  } finally {
    if (overviewController === controller) overviewController = null;
    updateActivity();
  }
}

function updateActivity() {
  const message = overviewController ? 'Retrieving your year from Trakt...'
    : refreshController ? 'Refreshing your year from Trakt...'
    : downloadControllers.size > 0 ? 'Preparing your download...'
    : Object.values(collections).some(state => state.loading) ? 'Loading your titles...'
    : '';
  $('#activityStatus').hidden = !message;
  $('#activityMessage').textContent = message;
}

function showGlobalError(message) {
  globalError.textContent = message;
  globalError.hidden = false;
  globalError.scrollIntoView?.({ block: 'nearest' });
}

function updateDownloadButtons() {
  updateActivity();
  for (const button of exportButtons) {
    button.disabled = !connected || loadedYear === null || overviewData === null || downloadControllers.size > 0;
    button.setAttribute('aria-label', `${button.textContent} · ${loadedYear ?? currentYear}`);
  }
}

function responseFilename(response, fallback) {
  const disposition = response.headers.get('Content-Disposition') || '';
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].replace(/^"|"$/g, ''));
    } catch {
      return fallback;
    }
  }
  const plain = disposition.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1] : fallback;
}

function exportUrl(type, year, sortValue, format, includeShowMetadata) {
  const base = `/api/v1/year-reviews/${year}/${type}`;
  const query = queryForSort(sortValue);
  if (format === 'rewind') return reviewPath(`${base}/export.json?${query}`, includeShowMetadata);
  return `${base}/export.csv?${query}&format=simkl`;
}

async function downloadExport(button) {
  if (!connected || loadedYear === null || button.disabled) return;
  const scope = {
    type: button.dataset.exportType,
    year: loadedYear,
    sort: selectedSort(button.dataset.exportType),
    format: button.dataset.exportFormat,
    includeShowMetadata: loadedShowMetadata,
    account: accountName
  };
  const plural = scope.type === 'movie' ? 'movies' : 'shows';
  const fallbackExtension = scope.format === 'rewind' ? 'json' : 'csv';
  const fallbackName = `trakt-my-year-${scope.year}-${scope.type}.${fallbackExtension}`;
  const version = viewVersion;
  const controller = new AbortController();
  downloadControllers.add(controller);
  updateDownloadButtons();
  downloadStatus.textContent = `Preparing ${scope.format === 'simkl' ? 'SIMKL' : 'Personal Rewind'} ${plural} · ${scope.year}…`;
  try {
    const response = await fetchResponse(exportUrl(scope.type, scope.year, scope.sort, scope.format, scope.includeShowMetadata), { signal: controller.signal });
    if (!response.ok) throw new Error(await responseError(response));

    const blob = await response.blob();
    const contentType = blob.type.toLowerCase();
    const validType = scope.format === 'rewind' ? contentType.startsWith('application/json')
      : contentType.startsWith('text/csv') || contentType.startsWith('application/zip');
    if (!validType) {
      throw new Error('The server returned an error instead of the requested download.');
    }
    if (controller.signal.aborted || !connected || scope.account !== accountName) return;
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = responseFilename(response, fallbackName);
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    if (version === viewVersion) {
      downloadStatus.textContent = `${scope.format === 'simkl' ? 'SIMKL' : 'Personal Rewind'} ${plural} · ${scope.year} downloaded.`;
    }
  } catch (exception) {
    if (exception.name !== 'AbortError' && version === viewVersion) {
      downloadStatus.textContent = `Download failed: ${exception.message}`;
    }
  } finally {
    downloadControllers.delete(controller);
    updateDownloadButtons();
  }
}

async function refreshYear() {
  if (!connected || !csrfToken || loadedYear === null || refreshController) return;
  const year = loadedYear;
  const version = viewVersion;
  const controller = new AbortController();
  refreshController = controller;
  for (const state of Object.values(collections)) {
    state.controller?.abort();
    state.controller = null;
    state.loading = false;
  }
  $('#refresh').disabled = true;
  collectionStatus.textContent = 'Refreshing…';
  globalError.hidden = true;
  updateActivity();

  try {
    const overview = await api(reviewPath(`/api/v1/year-reviews/${year}/refresh`), { method: 'POST', signal: controller.signal });
    if (controller.signal.aborted || version !== viewVersion || !connected) return;
    setOverview(overview);
    viewVersion++;
    invalidateCollections();
    renderOverview();
    refreshFailed = false;
    collections[activeType].sort = selectedSort(activeType);
    tableContainer.innerHTML = '<p class="empty-state">Loading refreshed data…</p>';
    collectionStatus.textContent = 'Loading refreshed data…';
    await loadCollection(activeType);
  } catch (exception) {
    if (exception.name === 'AbortError' || controller.signal.aborted || version !== viewVersion) return;
    refreshFailed = true;
    showGlobalError(`Could not refresh ${year}. Your previous results are still shown. ${exception.message}`);
  } finally {
    if (refreshController === controller) {
      refreshController = null;
      if (connected && loadedYear !== null) $('#refresh').disabled = false;
      updateCollectionStatus(activeType);
    }
  }
}

async function showTopTitles() {
  if (!connected || loadedYear === null) return;
  const type = activeType;
  const year = loadedYear;
  const version = viewVersion;
  const button = $('#topTitles');
  button.disabled = true;
  try {
    const result = await api(reviewPath(`/api/v1/year-reviews/${year}/${type}/top?limit=10`));
    if (version !== viewVersion || activeType !== type || !connected) return;
    const mediaLabel = type === 'movie' ? 'movies' : 'shows';
    $('#topTitle').textContent = `Top rated ${mediaLabel}`;
    const content = $('#topContent');
    if (result.items.length === 0) {
      content.innerHTML = '<p class="empty-state">No rated titles in this collection yet.</p>';
    } else {
      content.innerHTML = `<table class="top-table"><thead><tr><th scope="col">Title</th><th scope="col">Rating</th></tr></thead><tbody>${result.items.map(item => `<tr><td>${item.traktUrl ? `<a class="title-link" href="${safeUrl(item.traktUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title)}</a>` : escapeHtml(item.title)}</td><td class="rating">${item.personalRating == null ? '—' : escapeHtml(String(item.personalRating))}</td></tr>`).join('')}</tbody></table>`;
    }
    $('#topDialog').showModal();
  } catch (exception) {
    if (version === viewVersion) showGlobalError(exception.message);
  } finally {
    if (connected && loadedYear !== null) button.disabled = false;
  }
}

async function checkConnection() {
  if (connectionChecking) return;
  connectionChecking = true;
  let version = viewVersion;
  try {
    const status = await api('/api/v1/auth/status');
    if (version !== viewVersion) return;
    if (!status || typeof status.connected !== 'boolean' || (status.connected && typeof status.account !== 'string')) {
      throw new Error('The server returned an invalid connection status.');
    }
    const wasConnected = connected;
    const oldAccount = accountName;
    if (!status.connected) {
      clearPrivateData();
      $('#connection').textContent = 'Trakt not connected';
      $('#connection').className = 'connection error';
      $('#connect').hidden = false;
      $('#disconnect').hidden = true;
      return;
    }
    if (wasConnected && oldAccount !== status.account) {
      clearPrivateData();
      version = viewVersion;
    }

    connected = true;
    accountName = status.account;
    $('#connection').textContent = `Connected as ${accountName}`;
    $('#connection').className = 'connection connected';
    $('#connect').hidden = true;
    const csrf = await api('/api/v1/auth/csrf');
    if (version !== viewVersion || !connected || accountName !== status.account) return;
    if (!csrf || typeof csrf.requestToken !== 'string' || !csrf.requestToken) {
      throw new Error('The connection could not be verified. Reconnect Trakt.');
    }
    csrfToken = csrf.requestToken;
    $('#loadYear').disabled = false;
    $('#disconnect').hidden = false;
    if (!wasConnected || oldAccount !== accountName || loadedYear === null) {
      showCollection(activeType);
    }
    updateDownloadButtons();
  } catch (exception) {
    if (version !== viewVersion) return;
    clearPrivateData();
    $('#connection').textContent = exception.message;
  } finally {
    connectionChecking = false;
  }
}

yearInput.value = String(currentYear);
$('#page-title').textContent = `${currentYear}, watched.`;
updateDownloadButtons();
showCollection(activeType);

$('#yearForm').addEventListener('submit', event => {
  event.preventDefault();
  void loadYear();
});

$('#refresh').addEventListener('click', () => void refreshYear());
for (const button of exportButtons) {
  button.addEventListener('click', () => void downloadExport(button));
}
$('#topTitles').addEventListener('click', () => void showTopTitles());
$('#closeTop').addEventListener('click', () => $('#topDialog').close());

for (const tab of tabButtons) {
  tab.addEventListener('click', () => setActiveTab(tab.dataset.type));
  tab.addEventListener('keydown', event => {
    const currentIndex = tabButtons.indexOf(tab);
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabButtons.length;
    if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = tabButtons.length - 1;
    if (nextIndex !== currentIndex) {
      event.preventDefault();
      tabButtons[nextIndex].focus();
      setActiveTab(tabButtons[nextIndex].dataset.type);
    }
  });
}

for (const type of ['movie', 'show']) {
  $(`#${type}Sort`).addEventListener('change', () => {
    const state = collections[type];
    state.controller?.abort();
    collections[type] = createCollectionState();
    collections[type].sort = selectedSort(type);
    if (activeType === type) {
      tableContainer.replaceChildren();
      collectionStatus.textContent = 'Loading sorted titles…';
      void loadCollection(type);
    }
  });
}

$('#retry').addEventListener('click', () => void loadCollection(activeType, true));

$('#disconnect').addEventListener('click', async () => {
  if (!window.confirm('Disconnect this Trakt account on all app devices?')) return;
  try {
    await api('/api/v1/auth/trakt', { method: 'DELETE' });
    clearPrivateData();
    await checkConnection();
  } catch (exception) {
    showGlobalError(exception.message);
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void checkConnection();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) void checkConnection();
});

void checkConnection();
