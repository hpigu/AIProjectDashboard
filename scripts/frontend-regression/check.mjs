#!/usr/bin/env node
// 前端瀏覽器回歸驗證（#140）。可在本機或 CI 執行，只使用 Node.js 內建模組。
// 見同目錄 README.md。
//
// 用法：
//   node scripts/frontend-regression/check.mjs --base-url http://127.0.0.1:8091 [--cdp-port 9222]
//
// 前置需求：
//   1. 看板已用開發用埠號/資料庫啟動（見 README.md）
//   2. Chrome/Chromium 已以 --remote-debugging-port=<cdp-port> 啟動
//
// 設計原則：只用 Node 內建的 http/WebSocket client（Node 22 內建 WebSocket 全域
// 物件）驅動 Chrome DevTools Protocol，不引入 puppeteer/playwright 等 npm 套件。

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const args = parseArgs(process.argv.slice(2));
const baseUrl = args['base-url'] || 'http://127.0.0.1:8091';
const cdpPort = args['cdp-port'] || '9222';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      out[key] = value;
    }
  }
  return out;
}

async function newCdpSession(cdpHttpPort) {
  const res = await fetch(`http://127.0.0.1:${cdpHttpPort}/json/new?about:blank`, { method: 'PUT' });
  if (!res.ok) {
    throw new Error(`無法透過 CDP 開新分頁（${res.status}）。請確認 Chrome 已以 --remote-debugging-port=${cdpHttpPort} 啟動。`);
  }
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const eventLog = [];

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method) {
      eventLog.push(msg);
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Log.enable');
  await send('Security.enable');

  return {
    targetId: target.id,
    send,
    eventLog,
    close: () => ws.close(),
    async navigate(url) {
      eventLog.length = 0;
      await send('Page.navigate', { url });
      await waitForEvent(eventLog, 'Page.loadEventFired', 15000);
    },
    async eval(expression) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) {
        throw new Error(`前端腳本執行錯誤: ${JSON.stringify(result.exceptionDetails)}`);
      }
      return result.result.value;
    },
    async setViewport(width, height) {
      await send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: width < 768,
      });
    },
  };
}

async function waitForEvent(eventLog, method, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (eventLog.some((e) => e.method === method)) return;
    await sleep(50);
  }
  throw new Error(`等待事件逾時: ${method}`);
}

async function waitForPage(session, expression, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await session.eval(expression)) return;
    await sleep(50);
  }
  throw new Error('等待畫面更新逾時: ' + expression);
}

const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

async function checkNoHorizontalOverflow(session) {
  const sizes = [
    ['desktop 1440x900', 1440, 900],
    ['tablet 768x1024', 768, 1024],
    ['mobile 375x812', 375, 812],
  ];
  for (const [label, w, h] of sizes) {
    await session.setViewport(w, h);
    await session.navigate(`${baseUrl}/index.html`);
    const overflow = await session.eval(
      'document.documentElement.scrollWidth > document.documentElement.clientWidth'
    );
    if (overflow) {
      throw new Error(`${label} 發生水平溢出（scrollWidth > clientWidth）`);
    }
  }
}

async function checkNoConsoleErrors(session) {
  await session.setViewport(1440, 900);
  session.eventLog.length = 0;
  await session.navigate(`${baseUrl}/index.html`);
  await sleep(1000); // 讓非同步的初始 API 呼叫與渲染完成
  const errors = session.eventLog.filter(
    (e) => e.method === 'Log.entryAdded' && e.params.entry.level === 'error'
  );
  const runtimeExceptions = session.eventLog.filter((e) => e.method === 'Runtime.exceptionThrown');
  if (errors.length > 0 || runtimeExceptions.length > 0) {
    throw new Error(
      `偵測到 console error 或未捕捉例外: ${JSON.stringify([...errors, ...runtimeExceptions].slice(0, 3))}`
    );
  }
}

async function checkNoCspViolations(session) {
  await session.setViewport(1440, 900);
  session.eventLog.length = 0;
  await session.navigate(`${baseUrl}/index.html`);
  await sleep(1000);
  const violations = session.eventLog.filter(
    (e) => e.method === 'Log.entryAdded' && /Content Security Policy/i.test(e.params.entry.text || '')
  );
  if (violations.length > 0) {
    throw new Error(`偵測到 CSP violation: ${JSON.stringify(violations)}`);
  }
}

async function checkNoCrossOriginRequests(session) {
  await session.setViewport(1440, 900);
  session.eventLog.length = 0;
  await session.navigate(`${baseUrl}/index.html`);
  await sleep(1000);
  const requests = session.eventLog.filter((e) => e.method === 'Network.requestWillBeSent');
  const base = new URL(baseUrl);
  const crossOrigin = requests.filter((e) => {
    try {
      const u = new URL(e.params.request.url);
      return u.origin !== base.origin && u.protocol.startsWith('http');
    } catch {
      return false;
    }
  });
  if (crossOrigin.length > 0) {
    throw new Error(`偵測到跨 origin 請求: ${crossOrigin.map((e) => e.params.request.url).join(', ')}`);
  }
}

// ---- i18n（#145） ----
// 以下檢查需要真的執行 window.__i18n / localStorage / navigator，JUnit 端的
// I18nDictionaryTest 只能靜態掃描原始碼字串，無法驗證這些「執行期行為」。
// 涵蓋範圍見 README.md 對照表。

async function checkManualSwitchUpdatesHtmlLangAndPersists(session) {
  await session.setViewport(1440, 900);
  await session.eval(`window.localStorage.removeItem('board.locale')`);
  await session.navigate(`${baseUrl}/index.html`);

  const initialLocale = await session.eval('window.__i18n.state.locale');
  const other = initialLocale === 'en' ? 'zh-TW' : 'en';

  await session.eval(`window.__i18n.setLocale(${JSON.stringify(other)})`);
  const htmlLangAfterSwitch = await session.eval('document.documentElement.getAttribute("lang")');
  const expectedLang = other === 'en' ? 'en' : 'zh-Hant-TW';
  if (htmlLangAfterSwitch !== expectedLang) {
    throw new Error(`切換到 ${other} 後 html lang 應為 ${expectedLang}，實際為 ${htmlLangAfterSwitch}`);
  }

  const stored = await session.eval(`window.localStorage.getItem('board.locale')`);
  if (stored !== other) {
    throw new Error(`切換語言後 localStorage['board.locale'] 應為 ${other}，實際為 ${stored}`);
  }

  // reload 後應保留剛才手動切換的語言（不是重新偵測瀏覽器語言）。
  await session.navigate(`${baseUrl}/index.html`);
  const localeAfterReload = await session.eval('window.__i18n.state.locale');
  if (localeAfterReload !== other) {
    throw new Error(`reload 後語言應保留為 ${other}，實際為 ${localeAfterReload}`);
  }
  const htmlLangAfterReload = await session.eval('document.documentElement.getAttribute("lang")');
  if (htmlLangAfterReload !== expectedLang) {
    throw new Error(`reload 後 html lang 應維持 ${expectedLang}，實際為 ${htmlLangAfterReload}`);
  }
}

async function checkUnsupportedStoredLocaleFallsBackToDefault(session) {
  await session.setViewport(1440, 900);
  await session.navigate(`${baseUrl}/index.html`);
  // 讓儲存偏好與瀏覽器語言都不受支援，才會落到預設語系。
  await session.send('Emulation.setUserAgentOverride', {
    userAgent: await session.eval('navigator.userAgent'),
    acceptLanguage: 'fr-FR,fr',
  });
  await session.eval(`window.localStorage.setItem('board.locale', 'fr-FR')`);
  await session.navigate(`${baseUrl}/index.html`);
  const locale = await session.eval('window.__i18n.state.locale');
  if (locale !== 'zh-TW') {
    throw new Error(`不支援的 stored locale 'fr-FR' 應 fallback 到 zh-TW，實際為 ${locale}`);
  }
  const htmlLang = await session.eval('document.documentElement.getAttribute("lang")');
  if (htmlLang !== 'zh-Hant-TW') {
    throw new Error(`fallback 後 html lang 應為 zh-Hant-TW，實際為 ${htmlLang}`);
  }
  await session.eval(`window.localStorage.removeItem('board.locale')`);
}

async function checkBrowserLanguageDetectionWithoutStoredPreference(session) {
  await session.setViewport(1440, 900);
  await session.eval(`window.localStorage.removeItem('board.locale')`);
  // Emulation.setUserAgentOverride 可覆寫 navigator.language(s)，不需要真的
  // 改系統/瀏覽器語言設定即可驗證偵測邏輯。
  await session.send('Emulation.setUserAgentOverride', {
    userAgent: await session.eval('navigator.userAgent'),
    acceptLanguage: 'en-US,en;q=0.9',
  });
  await session.navigate(`${baseUrl}/index.html`);
  const locale = await session.eval('window.__i18n.state.locale');
  if (locale !== 'en') {
    throw new Error(`Accept-Language 為 en-US 且未存過偏好時應偵測為 en，實際為 ${locale}`);
  }

  await session.send('Emulation.setUserAgentOverride', {
    userAgent: await session.eval('navigator.userAgent'),
    acceptLanguage: 'zh-CN,zh;q=0.9',
  });
  await session.eval(`window.localStorage.removeItem('board.locale')`);
  await session.navigate(`${baseUrl}/index.html`);
  const zhCnLocale = await session.eval('window.__i18n.state.locale');
  if (zhCnLocale !== 'zh-TW') {
    throw new Error(`zh-CN（非 zh-TW/zh-Hant 變體）應 fallback 到 zh-TW，實際為 ${zhCnLocale}`);
  }
  await session.eval(`window.localStorage.removeItem('board.locale')`);
}

async function checkNoRawKeyFallbackVisibleInRenderedDom(session) {
  // ⚠ 開頭的 raw key 標記若出現在實際渲染的畫面文字中，代表有 key 對不上
  // （字典缺 key，或呼叫端打錯 key）。JUnit 的靜態掃描已比對過所有「字面值」
  // 呼叫，這裡额外用真實渲染結果雙重確認執行期沒有被遺漏的動態組出 key
  // （例如 blockerReason 的 key 是後端傳來的自由值組出來的，見 app.js
  // formatBlockerReason()）。
  await session.setViewport(1440, 900);
  for (const locale of ['zh-TW', 'en']) {
    await session.eval(`window.localStorage.setItem('board.locale', ${JSON.stringify(locale)})`);
    await session.navigate(`${baseUrl}/index.html`);
    await sleep(500);
    const bodyText = await session.eval('document.body.innerText');
    if (/⚠[\w.-]/.test(bodyText)) {
      throw new Error(`locale=${locale} 的畫面渲染結果中偵測到 raw key fallback 標記（⚠key），代表有 key 缺漏: ${bodyText.match(/⚠[\w.-]+/g)}`);
    }
  }
  await session.eval(`window.localStorage.removeItem('board.locale')`);
}

async function checkArchivedClaimability(session) {
  const source = `(() => {
    const originalFetch = window.fetch;
    const params = new URL(location.href).searchParams;
    const fixture = window.archiveFixture = {
      boardStatus: params.get('fixtureStatus'),
      summaryStatus: params.get('fixtureSummaryStatus'),
      delayGraph: params.has('delayGraph'),
      graphRequests: 0,
      graphAborted: false,
    };
    window.EventSource = class extends EventTarget {
      constructor() { super(); fixture.events = this; }
      close() {}
    };
    fixture.publishSummary = () => {
      // Use an event understood by the base branch to request a new project summary.
      fixture.events.dispatchEvent(new MessageEvent('project.created', { data: '{"projectId":1000}' }));
    };
    const task = { id: 5, title: 'Ready task', category: 'BACKEND', assignee: null, waitingFor: [] };
    window.fetch = (input, options) => {
      const path = new URL(input, location.href).pathname;
      if (path === '/api/projects') {
        return Promise.resolve(Response.json(fixture.summaryStatus
          ? [{ id: 999, name: 'Archive fixture', status: fixture.summaryStatus }]
          : []));
      }
      if (path === '/api/projects/999/board') {
        const board = {
          name: 'Archive fixture', status: fixture.boardStatus,
          columns: { TODO: [task], IN_PROGRESS: [], BLOCKED: [], DONE: [] },
        };
        if (fixture.delayBoard) {
          fixture.delayBoard = false;
          return new Promise(resolve => {
            fixture.releaseBoard = () => resolve(Response.json(board));
            options.signal.addEventListener('abort', () => { fixture.boardAborted = true; }, { once: true });
          });
        }
        return Promise.resolve(Response.json(board));
      }
      if (path === '/api/projects/999/dependencies') {
        fixture.graphRequests++;
        if (fixture.delayGraph) {
          fixture.delayGraph = false;
          return new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => {
              fixture.graphAborted = true;
              reject(new DOMException('Canceled in fixture', 'AbortError'));
            }, { once: true });
          });
        }
        return Promise.resolve(Response.json({ nodes: [{ ...task, status: 'TODO', claimable: true }], edges: [] }));
      }
      return originalFetch(input, options);
    };
  })();`;
  const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source });
  const count = selector => session.eval(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const waitUntil = async (predicate, message) => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await predicate()) return;
      await sleep(50);
    }
    throw new Error(message);
  };
  const waitFor = selector => waitUntil(() => count(selector), '看不到預期的畫面元素 ' + selector);

  try {
    const base = baseUrl + '/index.html?project=999';
    await session.setViewport(1440, 900);
    await session.navigate(base + '&fixtureStatus=ARCHIVED&fixtureSummaryStatus=ACTIVE');
    await waitFor('.task-card');
    if (await count('.board-header .archive-badge') !== 1) throw new Error('看板回傳封存時不應被過期的進行中摘要蓋過');

    await session.navigate(base + '&fixtureStatus=ARCHIVED&taskClaimable=true');
    await waitFor('.task-filters');
    if (await count('.task-card')) throw new Error('可認領篩選包含了封存專案的卡片');

    await session.navigate(base + '&fixtureStatus=ARCHIVED&view=dependencies');
    await waitFor('.dependency-node');
    if (await count('.dependency-node .claimable-badge')) throw new Error('相依圖顯示了過期的可認領標章');

    await session.navigate(base + '&fixtureStatus=ACTIVE&taskClaimable=true');
    await waitFor('.task-card');
    await session.eval('document.querySelector(".view-switch .dependencies-tab").click()');
    await waitFor('.dependency-node .claimable-badge');

    await session.navigate(base + '&fixtureStatus=ARCHIVED&fixtureSummaryStatus=ARCHIVED&delayGraph&view=dependencies');
    await waitFor('.view-switch button:first-child');
    await waitUntil(() => session.eval('window.archiveFixture.graphRequests === 1'), '未擱置原始相依圖查詢');
    await session.eval('document.querySelector(".view-switch button:first-child").click()');
    await session.eval(`(() => {
      const fixture = window.archiveFixture;
      fixture.boardStatus = 'ACTIVE';
      fixture.summaryStatus = 'ACTIVE';
      fixture.publishSummary();
    })()`);
    await waitUntil(() => session.eval('window.archiveFixture.graphAborted && window.archiveFixture.graphRequests === 2'),
      '專案還原時應取消背景中的舊圖請求並重新載入');
    await session.eval('document.querySelector(".view-switch .dependencies-tab").click()');
    await waitFor('.dependency-node .claimable-badge');

    await session.navigate(base + '&fixtureStatus=ACTIVE&fixtureSummaryStatus=ACTIVE&taskClaimable=true');
    await waitFor('.task-card');
    await session.eval(`(() => {
      const fixture = window.archiveFixture;
      fixture.delayBoard = true;
      fixture.boardStatus = 'ARCHIVED';
      fixture.summaryStatus = 'ARCHIVED';
      fixture.publishSummary();
    })()`);
    await waitUntil(() => session.eval('Boolean(window.archiveFixture.releaseBoard)'), '未擱置舊的封存看板回應');
    await session.eval(`(() => {
      const fixture = window.archiveFixture;
      fixture.boardStatus = 'ACTIVE';
      fixture.summaryStatus = 'ACTIVE';
      fixture.publishSummary();
    })()`);
    await waitUntil(() => session.eval('window.archiveFixture.boardAborted'), '快速還原時應取消舊的封存看板請求');
    await session.eval('window.archiveFixture.releaseBoard(); new Promise(resolve => requestAnimationFrame(resolve));');
    if (await count('.board-header .archive-badge') || await count('.task-card') !== 1) {
      throw new Error('較舊的封存回應覆寫了還原後的進行中看板');
    }
  } finally {
    await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

async function checkInterpolationRendersActualValues(session) {
  // conn.connected / conn.reconnecting 不含插值，改驗證有插值語法的
  // relTime 系列在渲染後不殘留 {n} 字面樣板（透過 t() 直接呼叫驗證，
  // 不依賴特定資料狀態）。
  await session.setViewport(1440, 900);
  await session.navigate(`${baseUrl}/index.html`);
  const rendered = await session.eval(`window.__i18n.t('relTime.secondsAgo', { n: 42 })`);
  if (rendered !== '42 秒前' && rendered !== '42s ago') {
    throw new Error(`插值結果不符預期，實際為: ${rendered}`);
  }
  if (rendered.includes('{n}')) {
    throw new Error(`插值後不應殘留 {n} 樣板字面值，實際為: ${rendered}`);
  }
}


// Isolated browser fixture: the real UI consumes mock GET responses and simulated
// EventSource events. No task or project is written to the running server.
async function checkMultipleWorkers(session) {
  const source = `(() => {
    const originalFetch = window.fetch;
    const tasks = [1, 2, 3].map(id => ({ id, title: 'Backend ' + id, category: 'BACKEND', assignee: 'backend-' + id, waitingFor: [] }));
    window.testBoard = { name: 'Worker fixture', columns: { TODO: [], IN_PROGRESS: tasks, BLOCKED: [], DONE: [] } };
    window.testBoardReads = 0;
    window.fetch = (url, options) => {
      const path = String(url).split('?')[0];
      if (path === '/api/projects/999/board') {
        window.testBoardReads++;
        return Promise.resolve(Response.json(window.testBoard));
      }
      if (path === '/api/projects') return Promise.resolve(new Response(JSON.stringify([{ id: 999, name: 'Worker fixture', status: 'ACTIVE', total: 3, counts: { TODO: 0, IN_PROGRESS: 3, BLOCKED: 0, DONE: 0 } }]), { headers: { 'Content-Type': 'application/json' } }));
      return originalFetch(url, options);
    };
    window.EventSource = class extends EventTarget {
      constructor() { super(); window.testEvents = this; }
      close() {}
    };
  })();`;
  const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source });
  try {
    await session.setViewport(1440, 900);
    await session.navigate(`${baseUrl}/index.html?project=999`);
    await sleep(500);
    const snapshot = () => session.eval(`(() => ({
      cards: [...document.querySelectorAll('.task-card')].map(card => ({ id: card.querySelector('.task-id').textContent, assignee: card.querySelector('.task-assignee')?.textContent.trim(), status: [...card.classList].find(c => c.startsWith('st-')), color: getComputedStyle(card.querySelector('.task-assignee')).color, font: getComputedStyle(card.querySelector('.task-assignee')).fontFamily })),
      counts: [...document.querySelectorAll('.column-count')].map(el => el.innerText.replace(/\\s+/g, ' ').trim()),
      progress: document.querySelector('.board-progress')?.textContent.trim(),
      muted: (() => { const el = document.createElement('span'); el.style.color = 'var(--muted)'; document.body.appendChild(el); const color = getComputedStyle(el).color; el.remove(); return color; })()
    }))()`);
    const initial = await snapshot();
    const expected = ['#1', '#2', '#3'];
    if (JSON.stringify(initial.cards.map(c => c.id)) !== JSON.stringify(expected) || initial.progress !== '0/3' || initial.counts[1] !== '3') throw new Error('初始卡片或統計不正確: ' + JSON.stringify(initial));
    await session.eval(`document.querySelector('.advanced-trigger').click()`);
    for (let i = 0; i < 3; i++) {
      const card = initial.cards[i];
      if (card.assignee !== '@backend-' + (i + 1) || card.status !== 'st-IN_PROGRESS' || card.color !== initial.muted || !card.font.includes('IBM Plex Mono')) throw new Error('工作者顯示或字體不正確: ' + JSON.stringify(card));
      await session.eval(`(() => { const select = document.querySelector('.filter-advanced select'); select.value = 'backend-${i + 1}'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await waitForBrowserState(session, 'document.querySelectorAll(".task-card").length === 1',
        '篩選後的離場動畫仍未結束');
      const filtered = await snapshot();
      if (filtered.cards.length !== 1 || filtered.cards[0].id !== expected[i] || filtered.progress !== '0/3' || filtered.counts[1] !== '1 / 3') throw new Error('assignee 篩選或統計不正確: ' + JSON.stringify(filtered));
    }
    await session.eval(`(() => { const select = document.querySelector('.filter-advanced select'); select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); const task = window.testBoard.columns.IN_PROGRESS.splice(1, 1)[0]; window.testBoard.columns.BLOCKED.push(task); window.testEvents.dispatchEvent(new MessageEvent('task.status_changed', { data: JSON.stringify({ projectId: 999, taskId: 2, from: 'IN_PROGRESS', to: 'BLOCKED' }) })); })()`);
    await sleep(1200); // allow Vue transition-group removal to finish
    const updated = await snapshot();
    if (JSON.stringify(updated.cards.map(c => c.id).sort()) !== JSON.stringify(expected) || updated.progress !== '0/3' || updated.counts[1] !== '2' || updated.counts[2] !== '1') throw new Error('狀態事件後卡片或統計不正確: ' + JSON.stringify(updated));
    const blocked = updated.cards.find(c => c.id === '#2');
    if (blocked.status !== 'st-BLOCKED' || blocked.assignee !== '@backend-2' || blocked.color !== initial.cards[1].color || blocked.font !== initial.cards[1].font) throw new Error('BLOCKED assignee 樣式或身分不正確: ' + JSON.stringify(blocked));
    await session.eval(`(() => { const task = window.testBoard.columns.BLOCKED.pop(); window.testBoard.columns.IN_PROGRESS.push(task); window.testEvents.dispatchEvent(new MessageEvent('task.status_changed', { data: JSON.stringify({ projectId: 999, taskId: 2, from: 'BLOCKED', to: 'IN_PROGRESS' }) })); })()`);
    await sleep(1200);
    const restored = await snapshot();
    if (JSON.stringify(restored.cards.map(c => c.id).sort()) !== JSON.stringify(expected) || restored.progress !== '0/3' || restored.counts[1] !== '3' || restored.counts[2] !== '0') throw new Error('恢復後卡片或統計不正確: ' + JSON.stringify(restored));
    const beforeBurst = await session.eval('window.testBoardReads');
    await session.eval(`(() => {
      window.testBoard.columns.IN_PROGRESS[0].title = 'Updated through SSE';
      const data = JSON.stringify({ projectId: 999, taskId: 1 });
      for (const type of ['tasks.created', 'task.updated', 'task.updated']) {
        window.testEvents.dispatchEvent(new MessageEvent(type, { data }));
      }
    })()`);
    await waitForPage(session, "document.body.textContent.includes('Updated through SSE')");
    const afterBurst = await session.eval('window.testBoardReads');
    if (afterBurst - beforeBurst !== 1) throw new Error('三個連續事件應合併成一個看板查詢');
  } finally {
    await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

async function checkSseRecovery(session) {
  const source = `(() => {
    const originalFetch = window.fetch;
    const NativeEventSource = window.EventSource;
    window.testProjectName = 'Before disconnect';
    window.projectRequests = [];
    window.EventSource = class extends NativeEventSource {
      constructor(url) {
        super(url);
        this.addEventListener('open', () => { window.testProjectName = 'After SSE reconnect'; });
      }
    };
    window.fetch = (url, options) => {
      if (!String(url).startsWith('/api/projects?')) return originalFetch(url, options);
      window.projectRequests.push(url);
      return Promise.resolve(Response.json([{ id: 999, status: 'ACTIVE', name: window.testProjectName,
        total: 1, counts: { TODO: 1, IN_PROGRESS: 0, BLOCKED: 0, DONE: 0 } }]));
    };
  })();`;
  const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source });
  const nameIs = value => `document.querySelector('.project-name')?.textContent.trim() === ${JSON.stringify(value)}`;
  const statusIs = key => `document.querySelector('.conn-status')?.innerText.trim() === window.__i18n.t('conn.${key}')`;
  try {
    await session.send('Page.bringToFront');
    await session.setViewport(375, 812);
    await session.send('Network.setBlockedURLs', { urls: [new URL('/api/events', baseUrl).href] });
    await session.navigate(`${baseUrl}/index.html`);
    await waitForPage(session, nameIs('Before disconnect'));
    const initial = await session.eval('window.projectRequests');
    if (initial.length !== 1 || !initial[0].includes('status=ALL')) throw new Error('預設專案清單應共用一次初始查詢');
    await session.eval("window.testProjectName = 'Updated while disconnected'");
    await waitForPage(session, statusIs('polling'), 22000);
    await waitForPage(session, nameIs('Updated while disconnected'));
    if (await session.eval('document.documentElement.scrollWidth > document.documentElement.clientWidth')) {
      throw new Error('輪詢狀態在行動尺寸造成水平溢出');
    }
    await session.send('Network.setBlockedURLs', { urls: [] });
    await session.eval("window.dispatchEvent(new Event('online'))");
    await waitForPage(session, statusIs('connected'), 20000);
    await waitForPage(session, nameIs('After SSE reconnect'));
  } finally {
    await session.send('Network.setBlockedURLs', { urls: [] });
    await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

const liveUpdateFixture = `(() => {
  const originalFetch = window.fetch;
  const date = '2026-01-01T00:00:00Z';
  const task = { id: 1, title: 'Initial task', category: 'BACKEND', assignee: null, waitingFor: [] };
  const project = { id: 999, name: 'Live fixture', status: 'ACTIVE', total: 1, updatedAt: date,
    counts: { TODO: 1, IN_PROGRESS: 0, BLOCKED: 0, DONE: 0 } };
  const entry = { id: 7, kind: 'PITFALL', title: 'Migration ordering', summary: '<b data-summary>Summary</b>', tags: ['migration'],
    sourceTaskId: 1, sourceCommit: 'abc1234', createdBy: 'worker-a', createdAt: date, status: 'ACTIVE' };
  const state = window.liveUpdateFixture = { task, project, requests: [], description: 'Original description' };
  window.fetch = (input, options) => {
    const url = new URL(input, window.location.href);
    state.requests.push(url.pathname + url.search);
    let body;
    if (url.pathname === '/api/projects') {
      const status = url.searchParams.get('status');
      body = [project, state.otherProject].filter(item => item && (status === 'ALL' || status === item.status));
    } else if (url.pathname === '/api/projects/1000/board') {
      body = { name: 'Second fixture', columns: { TODO: [], IN_PROGRESS: [], BLOCKED: [], DONE: [] } };
    } else if (url.pathname === '/api/projects/1000/knowledge') {
      body = [];
    } else if (url.pathname === '/api/projects/999/board') {
      body = { name: project.name, columns: { TODO: [task], IN_PROGRESS: [], BLOCKED: [], DONE: [] } };
    } else if (url.pathname === '/api/projects/999/dependencies') {
      body = { nodes: [{ ...task, status: 'TODO', claimable: true }], edges: [] };
    } else if (url.pathname === '/api/projects/999/knowledge') {
      if (state.knowledgeFailure) return Promise.resolve(new Response('unavailable', { status: 503 }));
      if (state.knowledgeEmpty) return Promise.resolve(Response.json([]));
      body = entry.title.toLowerCase().includes((url.searchParams.get('query') || '').toLowerCase()) ? [entry] : [];
    } else if (url.pathname === '/api/projects/999/knowledge/7') {
      body = { ...entry, content: '<b data-fixture="untrusted">Read the migration log</b>' };
    } else if (url.pathname === '/api/projects/999/tasks/1') {
      body = { ...task, status: 'TODO', description: state.description, history: [], prerequisites: [], downstreamTasks: [],
        completionEvidence: { summary: 'Recorded verification', completedBy: 'worker-a', completedAt: date,
          verifications: [{ id: 1, name: 'Regression passed', result: 'PASSED' }] } };
    } else {
      return originalFetch(input, options);
    }
    return Promise.resolve(Response.json(body));
  };
  window.EventSource = class extends EventTarget {
    constructor() { super(); state.events = this; }
    close() {}
  };
  state.send = (type, payload = {}) => {
    const event = new MessageEvent(type, { data: JSON.stringify(payload) });
    state.events['on' + type]?.(event);
    state.events.dispatchEvent(event);
  };
})();`;

async function withLiveUpdateFixture(session, query, run) {
  const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: liveUpdateFixture });
  try {
    await session.setViewport(1440, 900);
    await session.navigate(baseUrl + '/index.html' + query);
    await run();
  } finally {
    await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

async function waitForBrowserState(session, expression, message) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await session.eval(expression)) return;
    await sleep(50);
  }
  throw new Error(message);
}

async function checkKnowledgeBrowser(session) {
  await withLiveUpdateFixture(session, '?project=999', async () => {
    const click = selector => session.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const search = async query => {
      await session.eval(`(() => {
        const input = document.querySelector('.knowledge-view input');
        input.value = ${JSON.stringify(query)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.form.requestSubmit();
      })()`);
    };
    await waitForPage(session, 'document.querySelector(".knowledge-tab")');
    if (await session.eval('window.liveUpdateFixture.requests.some(path => path.includes("/knowledge"))')) {
      throw new Error('進入知識庫前就已讀取知識');
    }
    await click('.knowledge-tab');
    await waitForPage(session, 'document.querySelector(".knowledge-toggle")?.textContent.includes("Migration ordering")');
    if (!await session.eval('document.querySelector(".knowledge-summary")?.textContent === "<b data-summary>Summary</b>" && !document.querySelector(".knowledge-summary b")')) throw new Error('摘要未以純文字顯示');
    if (await session.eval('window.liveUpdateFixture.requests.includes("/api/projects/999/knowledge/7")')) {
      throw new Error('尚未展開就已取得全文');
    }
    await session.eval('window.liveUpdateFixture.knowledgeFailure = true');
    await search('failure');
    await waitForPage(session, 'document.querySelector(".knowledge-view [role=alert] button")');
    await session.eval('window.liveUpdateFixture.knowledgeFailure = false; window.liveUpdateFixture.knowledgeEmpty = true');
    await click('.knowledge-view [role=alert] button');
    await waitForPage(session, 'document.querySelector(".knowledge-view .empty-state")?.textContent === window.__i18n.t("knowledge.noMatches")');
    await session.eval('window.liveUpdateFixture.knowledgeEmpty = false');
    await search('');
    await waitForPage(session, 'document.querySelector(".knowledge-toggle")');
    await search('unmatched');
    await waitForPage(session, 'document.querySelector(".knowledge-view .empty-state")?.textContent === window.__i18n.t("knowledge.noMatches")');
    await search('Migration');
    await waitForPage(session, 'document.querySelector(".knowledge-toggle")');
    await click('.knowledge-toggle');
    await waitForPage(session, 'document.querySelector(".knowledge-content")?.textContent.includes("<b data-fixture")');
    if (await session.eval('!!document.querySelector(".knowledge-content b")')) throw new Error('知識內容被當作 HTML 解析');
    await click('.knowledge-source');
    await waitForPage(session, 'document.querySelector(".detail-description")?.textContent === "Original description"');
    await click('.detail-close');
    await waitForPage(session, 'document.activeElement.matches(".knowledge-source")');
    for (const locale of ['en', 'zh-TW']) {
      await session.eval(`window.__i18n.setLocale(${JSON.stringify(locale)})`);
      await waitForPage(session, 'document.querySelector(".knowledge-tab").textContent === window.__i18n.t("knowledge.title")');
      if (await session.eval('document.querySelector(".knowledge-view").textContent.includes("⚠")')) throw new Error('知識庫缺少翻譯');
      for (const width of [375, 768, 1440]) {
        await session.setViewport(width, 900);
        if (await session.eval('document.documentElement.scrollWidth > document.documentElement.clientWidth')) {
          throw new Error(`知識庫在 ${locale} / ${width}px 發生水平溢出`);
        }
      }
    }
    await session.eval(`history.pushState({ projectId: 1000 }, '', '?project=1000&view=knowledge'); window.dispatchEvent(new PopStateEvent('popstate'))`);
    await waitForPage(session, 'document.querySelector(".knowledge-view .empty-state")?.textContent === window.__i18n.t("knowledge.empty")');
    if (await session.eval('!!document.querySelector(".knowledge-toggle")')) throw new Error('切換專案後仍顯示舊知識');
    await session.navigate(baseUrl + '/index.html?project=999&view=knowledge');
    await waitForPage(session, 'document.querySelector(".knowledge-tab[aria-pressed=true]") && document.querySelector(".knowledge-toggle")');
  });
}

async function checkProjectListReconnect(session) {
  await withLiveUpdateFixture(session, '?projectSort=NAME', async () => {
    await waitForBrowserState(session, 'document.querySelector(".project-row")?.textContent.includes("Live fixture")', '缺少初始專案');
    await session.eval(`(() => {
      const fixture = window.liveUpdateFixture;
      fixture.send('open');
      fixture.requests.length = 0;
      fixture.send('error');
      fixture.send('error');
      fixture.send('error');
      fixture.project.name = 'Changed while offline';
      fixture.send('open');
    })()`);
    await waitForBrowserState(session, 'document.querySelector(".project-row")?.textContent.includes("Changed while offline")', '重連後的列表仍是舊資料');
    const requests = await session.eval('window.liveUpdateFixture.requests');
    const expected = ['/api/projects?status=ACTIVE&sort=NAME', '/api/projects?status=ALL&sort=UPDATED_DESC'];
    if (JSON.stringify(requests.sort()) !== JSON.stringify(expected)) {
      throw new Error('重連應各更新一次篩選與全域清單，實際為 ' + JSON.stringify(requests));
    }
    await session.eval(`(() => {
      const fixture = window.liveUpdateFixture;
      fixture.project.status = 'ARCHIVED';
      fixture.send('project.status_changed', { projectId: 999, from: 'ACTIVE', to: 'ARCHIVED' });
    })()`);
    await waitForBrowserState(session, '!document.querySelector(".project-row")', '封存後仍在進行中專案清單');
    await session.eval(`(() => {
      const fixture = window.liveUpdateFixture;
      fixture.project.status = 'ACTIVE';
      fixture.send('project.status_changed', { projectId: 999, from: 'ARCHIVED', to: 'ACTIVE' });
    })()`);
    await waitForBrowserState(session, 'document.querySelector(".project-row")?.textContent.includes("Changed while offline")', '還原後專案未回到清單');
  });
}

async function checkTaskEditRefreshesBoard(session) {
  await withLiveUpdateFixture(session, '?project=999&view=dependencies', async () => {
    const click = selector => session.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await waitForBrowserState(session, 'document.querySelector(".dependency-node")', '缺少初始相依節點');
    await click('.dependency-node');
    await waitForBrowserState(session, 'document.querySelector(".detail-description")?.textContent === "Original description"', '缺少初始任務詳情');
    await waitForBrowserState(session, 'document.querySelector(".detail-evidence")?.textContent.includes("Regression passed")',
      '任務詳情未顯示驗證紀錄');
    if (await session.eval('window.liveUpdateFixture.requests.some(path => path.endsWith("/acceptance"))')) {
      throw new Error('任務詳情仍要求簽署驗收摘要');
    }
    await session.eval(`(() => {
      const fixture = window.liveUpdateFixture;
      fixture.task.title = 'Edited task';
      fixture.description = 'Edited description';
      fixture.send('task.updated', { projectId: 999, taskId: 1 });
    })()`);
    await waitForBrowserState(session, 'document.querySelector(".detail-description")?.textContent === "Edited description"', '任務編輯後詳情未更新');
    await waitForBrowserState(session, 'document.querySelector(".dependency-title")?.textContent === "Edited task"', '任務編輯後相依圖未更新');
    await click('.detail-close');
    await waitForBrowserState(session, '!document.querySelector(".detail-drawer")', '任務詳情未關閉');
    await click('.view-switch button:first-child');
    await waitForBrowserState(session, 'document.querySelector(".task-card")?.textContent.includes("Edited task")', '任務編輯後看板未更新');
  });
}

async function checkRetiredWorkflowPanelIsAbsent(session) {
  for (const viewport of [[1440, 900], [390, 844]]) {
    await withLiveUpdateFixture(session, '?project=999', async () => {
      await session.setViewport(...viewport);
      await waitForBrowserState(session, 'document.querySelector(".task-card")', '缺少目前專案的任務');
      assert.equal(await session.eval('document.querySelectorAll(".workflow-panel").length'), 0);
      assert.equal(await session.eval('window.liveUpdateFixture.requests.some(path => path.endsWith("/workflow"))'), false);
    });
  }
}

async function checkDelayedStatusDoesNotDuplicateCounts(session) {
  await withLiveUpdateFixture(session, '?project=999', async () => {
    await waitForBrowserState(session, 'document.querySelector(".task-card")', '缺少目前專案的任務');
    await session.eval(`(() => {
      const fixture = window.liveUpdateFixture;
      fixture.otherProject = { ...fixture.project, id: 1000, name: 'Other project', hasBlocked: true,
        counts: { TODO: 0, IN_PROGRESS: 0, BLOCKED: 1, DONE: 0 } };
      fixture.send('task.updated', { projectId: 1000, taskId: 2 });
    })()`);
    await waitForBrowserState(session, 'document.querySelector(".blocked-elsewhere")?.textContent.includes("Other project")', '缺少其他專案的阻塞提示');
    await session.eval(`window.liveUpdateFixture.send('task.status_changed', { projectId: 1000, taskId: 2, from: 'TODO', to: 'BLOCKED' })`);
    await session.eval(`(() => {
      const fixture = window.liveUpdateFixture;
      fixture.otherProject.hasBlocked = false;
      fixture.otherProject.counts = { TODO: 0, IN_PROGRESS: 1, BLOCKED: 0, DONE: 0 };
      fixture.send('task.status_changed', { projectId: 1000, taskId: 2, from: 'BLOCKED', to: 'IN_PROGRESS' });
    })()`);
    await waitForBrowserState(session, '!document.querySelector(".blocked-elsewhere")', '延遲事件重複計算阻塞數，提示未消失');
  });
}

// Isolate presentation/error edge cases from Git itself. The local Git E2E fixture
// separately exercises the dashboard against an isolated Java server and real commits.
async function checkGitExplorerPresentation(session) {
  const commitSha = 'a'.repeat(40);
  const renamePatch = [
    'diff --git a/old b/new',
    '@@ -10,4 +20,3 @@',
    ' same',
    '-previous alpha',
    '-previous beta',
    '+<strong>literal markup</strong>' + ' long'.repeat(50),
    ' ending',
  ].join('\n');
  const longPatch = '@@ -0,0 +1,220 @@\n' + Array.from({ length: 220 }, (_, i) => '+line ' + (i + 1)).join('\n');
  const detail = { id: 51, title: 'Git UI fixture', status: 'DONE', category: 'BACKEND',
    description: 'Fixture task', prerequisites: [], downstreamTasks: [], history: [] };
  const metadata = {
    legacyCommitRef: 'older-completion-ref',
    evidenceRefs: ['older-completion-ref', 'earliest-completion-ref'],
    repositories: [{
      id: 303, name: 'UI fixture repository', status: 'AVAILABLE',
      linkedBranch: 'task-branch', linkedWorktree: 'second',
      commits: [{ sha: commitSha, verified: true, message: 'Rename', branch: 'retired', branchStatus: 'MISSING' }],
      worktrees: [{ id: 'primary', branch: 'main', current: true }, { id: 'second', branch: 'fixes' }],
    }],
  };
  const result = {
    truncated: true,
    files: [
      { path: '中文改名.txt', oldPath: '中文舊名.txt', status: 'RENAMED', additions: 1, deletions: 2, patch: renamePatch },
      { path: 'data.bin', status: 'ADDED', binary: true },
      { path: 'large.txt', status: 'ADDED', additions: 220, deletions: 0, patch: longPatch },
    ],
  };
  const source = `(() => {
    const originalFetch = window.fetch;
    const task = ${JSON.stringify(detail)};
    const cloudTask = { ...task, id: 52, title: 'Workers UI fixture' };
    window.gitRequests = [];
    window.EventSource = class extends EventTarget { close() {} };
    window.fetch = (url, options) => {
      const [path, query] = String(url).split('?');
      if (path === '/api/projects') return Promise.resolve(Response.json([{ id: 997, name: 'Git fixture', status: 'ACTIVE', total: 2, counts: { TODO: 0, IN_PROGRESS: 0, BLOCKED: 0, DONE: 2 } }]));
      if (path === '/api/projects/997/board') return Promise.resolve(Response.json({ name: 'Git fixture', columns: { TODO: [], IN_PROGRESS: [], BLOCKED: [], DONE: [task, cloudTask] } }));
      if (path === '/api/projects/997/tasks/51') return Promise.resolve(Response.json(task));
      if (path === '/api/projects/997/tasks/52') return Promise.resolve(Response.json(cloudTask));
      if (path.endsWith('/acceptance')) return Promise.resolve(Response.json({ canClose: false, passedCases: [], blockers: [], events: [] }));
      if (path === '/api/tasks/52/git') return Promise.resolve(Response.json({ error: 'LOCAL_GIT_UNAVAILABLE' }, { status: 501 }));
      if (path === '/api/tasks/51/git') return Promise.resolve(Response.json(${JSON.stringify(metadata)}));
      if (path === '/api/tasks/51/git/diff') {
        window.gitRequests.push(query);
        const params = new URLSearchParams(query);
        if (params.get('source') === 'STAGED') {
          return new Promise(resolve => setTimeout(() => resolve(Response.json({ files: [{ path: 'Old response' }] })), 450));
        }
        if (params.get('source') === 'WORKING') {
          return Promise.resolve(Response.json({ files: [], untracked: ['untracked.txt'], truncated: false }));
        }
        return Promise.resolve(Response.json(${JSON.stringify(result)}));
      }
      return originalFetch(url, options);
    };
  })();`;
  const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source });
  async function click(selector) {
    await session.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }
  async function select(selector, value) {
    await session.eval(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)});
      field.value = ${JSON.stringify(value)};
      field.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }
  try {
    for (const [width, height] of [[1440, 900], [375, 812], [812, 375]]) {
      await session.setViewport(width, height);
      await session.navigate(`${baseUrl}/index.html?project=997`);
      await waitForPage(session, "document.querySelectorAll('.task-card').length === 2");
      await click('.task-card');
      await waitForPage(session, "document.querySelector('.git-explorer-toggle')");
      await click('.git-explorer-toggle');
      await waitForPage(session, "document.querySelector('.git-patch-unified')");
      const code = await session.eval(`(() => {
        const explorer = document.querySelector('.git-explorer');
        const pane = explorer.querySelector('.git-patch-pane');
        return {
          literal: pane.textContent.includes('<strong>literal markup</strong>') && !pane.querySelector('strong'),
          scrollable: pane.scrollWidth > pane.clientWidth,
          contained: document.documentElement.scrollWidth === document.documentElement.clientWidth
            && document.querySelector('.detail-drawer').scrollWidth === document.querySelector('.detail-drawer').clientWidth,
          rename: explorer.querySelector('.git-file-list').textContent.includes('中文舊名.txt → 中文改名.txt'),
          truncated: explorer.querySelector('[role="status"]').textContent.includes(window.__i18n.t('git.truncated')),
          deletedBranch: explorer.querySelector('.git-ref-info').textContent.includes(window.__i18n.t('git.branchMissing')),
          taskBranch: explorer.querySelector('.git-ref-info').textContent.includes('task-branch'),
          historicalRefs: explorer.querySelectorAll('.git-history-refs li').length === 2,
        };
      })()`);
      if (Object.values(code).some(value => !value)) throw new Error(`Unified Diff (${width}px): ${JSON.stringify(code)}`);
      await click('.git-layout button:nth-child(2)');
      const paired = await session.eval(`(() => {
        const before = document.querySelector('.git-patch-before').children;
        const after = document.querySelector('.git-patch-after').children;
        return before.length === after.length &&
          before[2].textContent.includes('11') && before[2].textContent.includes('previous alpha') &&
          after[2].textContent.includes('21') && after[2].textContent.includes('literal markup') &&
          before[3].textContent.includes('12') && after[3].classList.contains('git-line-spacer') &&
          before[4].textContent.includes('13') && after[4].textContent.includes('22');
      })()`);
      if (!paired) throw new Error(`Side-by-side Diff 行號或對齊錯誤（${width}px）`);

      await click('.git-file-list li:nth-child(2) button');
      await waitForPage(session, "document.querySelector('.git-explorer').textContent.includes(window.__i18n.t('git.binaryNoPatch'))");
      await click('.git-file-list li:nth-child(3) button');
      await waitForPage(session, "document.querySelectorAll('.git-patch-after .git-line-added').length === 199");
      await click('.git-patch-pagination button');
      await waitForPage(session, "document.querySelectorAll('.git-patch-after .git-line-added').length === 220");

      await select('.git-source', 'STAGED');
      await waitForPage(session, "window.gitRequests.some(query => query.includes('source=STAGED') && query.includes('worktreeId=second'))");
      await select('.git-source', 'WORKING');
      await select('.git-worktree', 'primary');
      await waitForPage(session, "document.querySelector('.git-untracked')?.textContent.includes('untracked.txt') && window.gitRequests.some(query => query.includes('source=WORKING') && query.includes('worktreeId=primary'))");
      await sleep(475);
      if (await session.eval("document.querySelector('.git-explorer').textContent.includes('Old response')")) {
        throw new Error('較舊的 Staged 回應覆蓋 Working tree 異動');
      }
      if (await session.eval("window.gitRequests.some(query => query.includes('source=WORKING') && query.includes('worktreeId=second'))")) {
        throw new Error('快速切換來源與 Worktree 應合併成最新的 Git 查詢');
      }

      await click('.detail-close');
      await waitForPage(session, "!document.querySelector('.detail-drawer')");
      await click('.task-card:nth-child(2)');
      await waitForPage(session, "document.querySelector('.git-explorer-toggle')");
      await click('.git-explorer-toggle');
      await waitForPage(session, "document.querySelector('.git-error')?.textContent.includes(window.__i18n.t('git.unsupported'))");
    }
  } finally {
    await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

async function main() {
  console.log(`目標: ${baseUrl}（CDP port ${cdpPort}）\n`);
  const session = await newCdpSession(cdpPort);
  try {
    await check('知識庫搜尋、延遲載入全文、純文字顯示與來源任務', () => checkKnowledgeBrowser(session));
    await check('多 Worker 顯示、篩選與事件合併', () => checkMultipleWorkers(session));
    await check('Git Diff 分欄、截斷、切換來源與 Workers 降級', () => checkGitExplorerPresentation(session));
    await check('SSE 中斷時定期更新，重連後重新同步', () => checkSseRecovery(session));
    await check('重連、封存與還原刷新專案清單', () => checkProjectListReconnect(session));
    await check('任務編輯刷新看板、相依圖與已開啟的詳情', () => checkTaskEditRefreshesBoard(session));
    await check('延遲的狀態事件不會重複計算阻塞數', () => checkDelayedStatusDoesNotDuplicateCounts(session));
    await check('RWD 三尺寸無水平溢出', () => checkNoHorizontalOverflow(session));
    await check('console 無錯誤/未捕捉例外', () => checkNoConsoleErrors(session));
    await check('無 CSP violation', () => checkNoCspViolations(session));
    await check('零跨 origin 請求', () => checkNoCrossOriginRequests(session));
    await check('封存與還原的認領篩選和相依圖', () => checkArchivedClaimability(session));
    await check('專案看板不顯示已移除的 Git 流程面板，也不請求舊 API', () => checkRetiredWorkflowPanelIsAbsent(session));
    await check('i18n: 手動切換更新 html lang 並於 reload 後保留', () => checkManualSwitchUpdatesHtmlLangAndPersists(session));
    await check('i18n: 不支援的 stored locale fallback 到 zh-TW', () => checkUnsupportedStoredLocaleFallsBackToDefault(session));
    await check('i18n: 無 stored 偏好時依瀏覽器語言偵測（含 zh-CN fallback）', () => checkBrowserLanguageDetectionWithoutStoredPreference(session));
    await check('i18n: 兩語系渲染結果皆無 raw key fallback（⚠key）', () => checkNoRawKeyFallbackVisibleInRenderedDom(session));
    await check('i18n: 插值正確渲染、不殘留樣板字面值', () => checkInterpolationRendersActualValues(session));
  } finally {
    session.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通過`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('腳本執行失敗:', err);
  process.exitCode = 1;
});
