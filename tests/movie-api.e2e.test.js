const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
let server;
let chrome;
let cdp;

function serveStatic() {
  return new Promise((resolve, reject) => {
    server = http.createServer((request, response) => {
      const requested = decodeURIComponent((request.url || '/').split('?')[0]);
      const relative = requested === '/' ? 'index.html' : requested.replace(/^\/+/, '');
      const file = path.resolve(root, relative);
      if (!file.startsWith(`${root}${path.sep}`) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        response.writeHead(404); response.end('Not found'); return;
      }
      const contentType = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream';
      response.writeHead(200, { 'Content-Type': contentType });
      fs.createReadStream(file).pipe(response);
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    server.on('error', reject);
  });
}

async function waitFor(predicate, timeoutMs = 10000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw lastError || new Error('Timed out waiting for browser state');
}

class CdpClient {
  constructor(url) { this.url = url; this.nextId = 0; this.pending = new Map(); this.socket = new WebSocket(url); }
  async connect() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }
  command(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(details.exception?.description || details.text || 'Browser evaluation failed');
    }
    return result.result && result.result.value;
  }
  close() { this.socket.close(); }
}

async function browserJson(port, endpoint) {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`);
  return response.json();
}

async function startBrowser(port, pagePort) {
  const debugPort = 10000 + Math.floor(Math.random() * 2000);
  chrome = spawn('chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-allow-origins=*', `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=/tmp/streamapp-e2e-${process.pid}`, `http://127.0.0.1:${pagePort}/index.html`
  ], { stdio: 'ignore' });
  const targetUrl = `http://127.0.0.1:${pagePort}/index.html`;
  await waitFor(() => browserJson(debugPort, '/json/list').then(list => list.find(item => item.type === 'page' && item.webSocketDebuggerUrl && item.url === targetUrl)), 15000);
  const pages = await browserJson(debugPort, '/json/list');
  cdp = new CdpClient(pages.find(item => item.type === 'page' && item.url === targetUrl).webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.command('Runtime.enable');
  await waitFor(() => cdp.evaluate('document.readyState === "complete" && document.scripts.length > 0 && document.body && document.body.children.length > 0'));
  return port;
}

test.before(async () => {
  const pagePort = await serveStatic();
  await startBrowser(null, pagePort);
  await cdp.evaluate('window.__productionPlayMovieApiItem = playMovieApiItem');
});

test.after(async () => {
  cdp?.close();
  if (chrome && !chrome.killed) chrome.kill('SIGTERM');
  await new Promise(resolve => server?.close(resolve));
});

test('keeps the watching card hidden until a resource is selected, then preserves Browse All access', { concurrency: false }, async () => {
  const state = await cdp.evaluate(`(() => {
    dismissSelectedResourceCard();
    openSearch('movieapi-movie');
    window.__realPlayMovieApiItem = window.__productionPlayMovieApiItem;
    window.playMovieApiItem = () => {};
    renderMovieApiResults([{ id: '3737', title: 'Test Movie', description: 'A complete resource description.', year: '2026' }], 'movie');
    const card = document.querySelector('#api-results .api-card');
    const before = document.getElementById('selected-resource-card').classList.contains('active');
    const settingsBefore = document.getElementById('settings-resource-summary').classList.contains('active');
    card.click();
    return { before, settingsBefore, after: document.getElementById('selected-resource-card').classList.contains('active'), settingsAfter: document.getElementById('settings-resource-summary').classList.contains('active'), title: document.getElementById('selected-resource-title').textContent, settingsTitle: document.getElementById('settings-resource-title').textContent, cta: card.querySelector('.api-card-cta')?.textContent, resultCards: document.querySelectorAll('#api-results .api-card').length };
  })()`);
  assert.equal(state.before, false);
  assert.equal(state.settingsBefore, false);
  assert.equal(state.after, true);
  assert.equal(state.settingsAfter, true);
  assert.equal(state.title, 'Test Movie');
  assert.equal(state.settingsTitle, 'Test Movie');
  assert.equal(state.cta, '▶ WATCH NOW');
  assert.equal(state.resultCards, 1);

  const browse = await cdp.evaluate(`(() => {
    document.getElementById('selected-resource-browse').click();
    return { overlay: document.getElementById('search-overlay').style.display, query: document.getElementById('search-input').value, cards: document.querySelectorAll('#api-results .api-card').length };
  })()`);
  assert.equal(browse.overlay, 'flex');
  assert.equal(browse.cards, 1);
  await cdp.evaluate('window.playMovieApiItem = window.__productionPlayMovieApiItem; closeSearch(); dismissSelectedResourceCard();');
});

test('opens Search Series and confirms season and episode in the in-app picker', { concurrency: false }, async () => {
  const result = await cdp.evaluate(`(() => {
    window.__pickerSelection = null;
    window.__realPlayMovieApiItem = window.__productionPlayMovieApiItem;
    window.playMovieApiItem = (...args) => { window.__pickerSelection = args; };
    openSearch('movieapi-tv');
    renderMovieApiResults([{ id: '77', title: 'Test Series', description: 'Test description' }], 'tv');
    document.querySelector('#api-results .api-card').click();
    return {
      heading: document.getElementById('search-head-title').textContent,
      pickerVisible: document.getElementById('movie-api-episode-overlay').style.display === 'flex',
      seasonOptions: document.getElementById('movie-api-season').options.length,
      episodeOptions: document.getElementById('movie-api-episode').options.length
    };
  })()`);
  assert.equal(result.heading, '📺 SEARCH SERIES');
  assert.equal(result.pickerVisible, true);
  assert.equal(result.seasonOptions, 99);
  assert.equal(result.episodeOptions, 999);

  const selection = await cdp.evaluate(`(() => {
    document.getElementById('movie-api-season').value = '2';
    document.getElementById('movie-api-episode').value = '7';
    document.getElementById('movie-api-episode-confirm').click();
    return new Promise(resolve => setTimeout(() => resolve({ visible: document.getElementById('movie-api-episode-overlay').style.display, args: window.__pickerSelection }), 50));
  })()`);
  assert.equal(selection.visible, 'none');
  assert.equal(selection.args[0], '77');
  assert.equal(selection.args[2], 'tv');
  assert.equal(selection.args[3], 2);
  assert.equal(selection.args[4], 7);
  await cdp.evaluate('window.playMovieApiItem = window.__productionPlayMovieApiItem');
});

test('keeps trailer playback explicit when full Movie API playback is blocked', { concurrency: false }, async () => {
  const state = await cdp.evaluate(`(async () => {
    window.__trailerPlayed = null;
    window.__restrictionBanner = null;
    movieApiFetch = async () => { const error = new Error('Provider access blocked'); error.code = 'UPSTREAM_ACCESS_BLOCKED'; error.retryable = false; throw error; };
    movieApiTrailer = () => 'https://www.youtube.com/watch?v=test-trailer';
    playDirectMedia = (...args) => { window.__trailerPlayed = args; return true; };
    showProviderRestrictionBanner = (...args) => { window.__restrictionBanner = args; };
    await window.__productionPlayMovieApiItem('77', 'Test Series', 'tv', 2, 7, { id: '77', title: 'Test Series' });
    return {
      status: document.getElementById('player-status').textContent,
      actions: [...document.querySelectorAll('#player-status .player-action')].map(button => button.textContent),
      trailerPlayedBeforeClick: Boolean(window.__trailerPlayed),
      bannerTitle: window.__restrictionBanner && window.__restrictionBanner[0]
    };
  })()`);
  assert.match(state.status, /Full episode S2 E7 playback is blocked/);
  assert.deepEqual(state.actions, ['▶ PLAY OFFICIAL TRAILER']);
  assert.equal(state.trailerPlayedBeforeClick, false);
  assert.equal(state.bannerTitle, 'Test Series');

  const afterClick = await cdp.evaluate(`(() => {
    document.querySelector('#player-status .player-action').click();
    return { trailerPlayed: window.__trailerPlayed, status: document.getElementById('player-status').textContent };
  })()`);
  assert.equal(afterClick.trailerPlayed[0], 'https://www.youtube.com/watch?v=test-trailer');
  assert.match(afterClick.status, /Playing the official trailer/);
  assert.match(afterClick.status, /Full episode playback is still unavailable/);
});

test('keeps resource cards and Settings summary within mobile, tablet, and desktop viewports', { concurrency: false }, async () => {
  const viewports = [
    { name: 'small phone', width: 360, height: 800, mobile: true },
    { name: 'large phone', width: 390, height: 844, mobile: true },
    { name: 'tablet', width: 768, height: 1024, mobile: true },
    { name: 'desktop', width: 1366, height: 768, mobile: false }
  ];
  for (const viewport of viewports) {
    await cdp.command('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });
    const state = await cdp.evaluate(`(() => {
      dismissSelectedResourceCard();
      openSearch('movieapi-movie');
      window.playMovieApiItem = () => new Promise(() => {});
      renderMovieApiResults([
        { id: '1', title: 'A Long Resource Title That Must Stay Contained', description: 'A resource description that should remain readable without breaking the page layout.', year: '2026' },
        { id: '2', title: 'Second Resource', description: 'Another resource card.' }
      ], 'movie');
      const resultCard = document.querySelector('#api-results .api-card');
      resultCard.click();
      document.getElementById('search-overlay').style.display = 'flex';
      document.getElementById('admin-overlay').style.display = 'flex';
      const boxes = [document.getElementById('search-overlay'), resultCard, document.getElementById('selected-resource-card'), document.getElementById('admin-overlay'), document.getElementById('settings-resource-summary')].map(node => { const rect = node.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }; });
      const wide = [...document.querySelectorAll('body *')].filter(node => node.scrollWidth > innerWidth + 1 || node.getBoundingClientRect().right > innerWidth + 1).slice(0, 8).map(node => ({ id: node.id, className: node.className, scrollWidth: node.scrollWidth, right: node.getBoundingClientRect().right }));
      const navDisplays = ['.stream-nav', '.mobile-bottom-nav'].map(selector => getComputedStyle(document.querySelector(selector)).display);
      const visibleNavButtons = [...document.querySelectorAll('nav [data-nav]')].filter(button => getComputedStyle(button.closest('nav')).display !== 'none');
      const navBoxes = visibleNavButtons.map(button => { const rect = button.getBoundingClientRect(); return { left: rect.left, right: rect.right, width: rect.width }; });
      return { viewport: { width: innerWidth, height: innerHeight }, scrollWidth: document.documentElement.scrollWidth, boxes, wide, navDisplays, activeNavCount: visibleNavButtons.filter(button => button.classList.contains('active')).length, navBoxes };
    })()`);
    assert.equal(state.viewport.width, viewport.width, `${viewport.name}: viewport width`);
    assert.ok(state.scrollWidth <= viewport.width + 1, `${viewport.name}: horizontal overflow ${state.scrollWidth}px > ${viewport.width}px; ${JSON.stringify(state.wide)}`);
    assert.equal(state.navDisplays.filter(display => display !== 'none').length, 1, `${viewport.name}: duplicate navigation systems visible`);
    assert.equal(state.activeNavCount, 1, `${viewport.name}: navigation active state is ambiguous`);
    for (const navBox of state.navBoxes) assert.ok(navBox.left >= -1 && navBox.right <= viewport.width + 1 && navBox.width >= 40, `${viewport.name}: navigation control is clipped or too small: ${JSON.stringify(state.navBoxes)}`);
    for (const [index, box] of state.boxes.entries()) {
      assert.ok(box.width > 0 && box.height > 0, `${viewport.name}: box ${index} has no size`);
      assert.ok(box.left >= -1 && box.right <= viewport.width + 1, `${viewport.name}: box ${index} is clipped horizontally`);
    }
    await cdp.evaluate('document.getElementById("admin-overlay").style.display = "none"; closeSearch(); dismissSelectedResourceCard();');
  }
  await cdp.command('Emulation.clearDeviceMetricsOverride');
  await cdp.evaluate('window.playMovieApiItem = window.__productionPlayMovieApiItem');
});
