// ==UserScript==
// @name Poker Patio Equity Research v1.61
// @version 1.61.57
// @description Play-chip research engine: exact small-table equity and multiway action EV. Use only where automation is explicitly authorized.
// @match https://pokerpatio.com/mp*
// @match https://play.pokerpatio.com/mp*
// @match https://pokerpatio.com/pg*
// @match https://play.pokerpatio.com/pg*
// @match https://pokerpatio.com/lobbies*
// @match https://play.pokerpatio.com/lobbies*
// @match https://pokerpatio.com/tournaments*
// @match https://play.pokerpatio.com/tournaments*
// @grant unsafeWindow
// @grant GM_openInTab
// @grant GM_getValue
// @grant GM_setValue
// @grant GM_deleteValue
// @grant GM_addValueChangeListener
// @grant GM_removeValueChangeListener
// @grant GM_getTab
// @grant GM_saveTab
// @grant GM_getTabs
// @grant window.close
// @sandbox JavaScript
// @run-at document-idle
// ==/UserScript==
(() => {
  'use strict';
  const gameWindow = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  const pagePath = (window.location?.pathname || '').replace(/\/$/, '');
  const sessionKey = 'patio-autoplay-managed';
  const minimumBlindKey = 'patio-autoplay-minimum-big-blind-v3';
  const defaultMinimumBlind = 2000;
  const displayVersion = 'v1.61.57';
  const minimumTournamentBuyIn = 400001;
  const MIN_EFFECTIVE_SAMPLES = 400;
  function thinkingBudget(opponents, deadline = Infinity, now = performance.now()) {
    const tier = opponents >= 6 ? [48000, 96000, 6000, 1500] :
      opponents >= 3 ? [24000, 48000, 4000, 1100] : [12000, 24000, 2500, 650];
    if (!Number.isFinite(deadline)) return { target: 3000, max: 10000, equityMs: 850, wagerMs: 100 };
    const available = Math.max(0, deadline - now);
    const wagerMs = Math.min(tier[3], available * 0.22);
    return { target: tier[0], max: tier[1], equityMs: Math.min(tier[2], Math.max(0, available - wagerMs)), wagerMs };
  }
  function highStakeFloor() {
    try {
      const value = Number(window.localStorage?.getItem(minimumBlindKey));
      return Number.isSafeInteger(value) && value >= defaultMinimumBlind ? value : defaultMinimumBlind;
    } catch { return defaultMinimumBlind; }
  }
  // Manually opened tables use the live blind; lobby registration policy is separate.
  function tableEligibility(gm) {
    if (gm?.tableUsesChips?.() !== true) return 'Waiting for a verified virtual-chip table.';
    if (gm.state?.tournamentId || pagePath.startsWith('/tournaments/play/')) {
      const entry = loadSession().tournament;
      return entry?.currencyType === 'chips' && entry.buyIn >= minimumTournamentBuyIn &&
        (pagePath === '/tournaments/play/' + entry.id || gm.state?.tournamentId === entry.id) ? null :
        'Waiting for a verified high-stakes play-chip tournament entry.';
    }
    const blind = gm?.state?.gameSettings?.big_blind;
    if (!Number.isSafeInteger(blind) || blind <= 0) return 'Waiting for the verified live big blind.';
    const floor = highStakeFloor();
    if (blind < floor) return 'Current big blind: ' + blind.toLocaleString('en-US') +
      ' · minimum: ' + floor.toLocaleString('en-US') + ' chips.';
    return null;
  }
  function tournamentUsesPlayChips(event) {
    return event?.currencyType === 'chips';
  }
  const sendReserveMS = 1200;
  const seatedStates = new Set(['playing', 'folded', 'waiting_to_play', 'away']);
  const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
  const liveTabKey = 'patioAutoplayRoom';
  const entryTimeout = 120000;
  const recoveryDelays = [120000, 300000, 600000, 1800000];
  const closedTableStates = new Set(['close-ready', 'unaffordable', 'no-slot']);
  const launchKey = token => 'patio-autoplay-ring-launch:' + token;
  const reportKey = token => 'patio-autoplay-ring-status:' + token;
  function loadSession() {
    try {
      const stored = JSON.parse(window.sessionStorage?.getItem(sessionKey) || '{}');
      return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    } catch { return {}; }
  }
  function saveSession(values) {
    try {
      window.sessionStorage.setItem(sessionKey, JSON.stringify({ ...loadSession(), ...values }));
      return true;
    } catch { return false; }
  }
  function createRecovery(scope, text, beforeReload = () => {}) {
    let fault;
    let failingSince;
    let healthySince;
    let reloadUntil = 0;
    let saved = loadSession().recovery;
    if (saved?.scope !== scope) saved = undefined;
    const check = (message, grace = 90000) => {
      const now = Date.now();
      if (now < reloadUntil || !scope || typeof window.location?.reload !== 'function') return;
      if (message === null || window.navigator?.onLine === false) {
        fault = failingSince = healthySince = undefined;
        return;
      }
      if (!message) {
        fault = failingSince = undefined;
        healthySince ??= now;
        if (saved && now - healthySince >= recoveryDelays[0] && saveSession({ recovery: null })) saved = undefined;
        return;
      }
      healthySince = undefined;
      if (message !== fault) {
        fault = message;
        failingSince = now;
      }
      if (now - failingSince < grace) return;
      const remaining = saved?.retryAt - now;
      if (remaining > 0) {
        text.textContent = message + ' Retrying refresh in ' + Math.ceil(remaining / 1000) + 's.';
        return;
      }
      const attempt = Math.min(Number.isInteger(saved?.attempt) && saved.attempt >= 0 ? saved.attempt : 0,
        recoveryDelays.length - 1);
      const next = { scope, attempt: attempt + 1, retryAt: now + recoveryDelays[attempt] };
      if (!saveSession({ recovery: next })) {
        text.textContent = message + ' Refresh needs tab session storage.';
        return;
      }
      saved = next;
      beforeReload();
      text.textContent = message + ' Refreshing this tab…';
      reloadUntil = now + 30000;
      try { window.location.reload(); }
      catch {
        reloadUntil = 0;
        text.textContent = message + ' The browser did not refresh this tab.';
      }
    };
    return { check, get reloading() { return Date.now() < reloadUntil; } };
  }
  function publishTableTab(room) {
    if (typeof GM_getTab !== 'function' || typeof GM_saveTab !== 'function') return;
    GM_getTab(tab => {
      const data = { ...tab };
      if (room) data[liveTabKey] = room;
      else if (Object.hasOwn(data, liveTabKey)) delete data[liveTabKey];
      else return;
      GM_saveTab(data);
    });
  }
  function highestTable(rows, skip, includeWaitlists = false, minimumBlind = 1) {
    const excluded = skip instanceof Set ? skip : new Set([skip]);
    return (rows || []).filter(row => row.tableType === 'public' && row.currencyType === 'chips' &&
      row.canJoin === true && validId(row.roomId) && !excluded.has(row.roomId) &&
      Number.isFinite(row.maxBet) && row.maxBet >= minimumBlind && Number.isInteger(row.playerCount) &&
      Number.isInteger(row.maxPlayerCount) && row.maxPlayerCount > 0 && row.playerCount > 0 &&
      (includeWaitlists || row.playerCount < row.maxPlayerCount))
      .sort((a, b) => b.maxBet - a.maxBet || b.playerCount - a.playerCount)[0];
  }
  function buyIn(event) {
    return Number(String(event.buyIn ?? '').replaceAll(',', ''));
  }
  function entryCost(event) {
    return buyIn(event) + Number(String(event.fee ?? 0).replaceAll(',', ''));
  }
  function highestTournament(rows, now) {
    return (rows || []).filter(event => {
      const start = Date.parse(event.scheduledStart);
      const cost = entryCost(event);
      return validId(event.id) && !event.isRegistered && event.state === 'registering' &&
        event.registrationOpen === true && tournamentUsesPlayChips(event) && Number.isSafeInteger(buyIn(event)) && buyIn(event) >= minimumTournamentBuyIn &&
        Number.isSafeInteger(cost) && cost >= buyIn(event) &&
        start >= now && start - now <= 30 * 60 * 1000 &&
        (!event.maxParticipants || Number(event.playerCount) < Number(event.maxParticipants));
    }).sort((a, b) => buyIn(b) - buyIn(a))[0];
  }
  function manageLobby(panel) {
    const text = document.createElement('div');
    const button = document.createElement('button');
    const isTournament = pagePath === '/tournaments';
    const recovery = createRecovery(pagePath, text);
    let minimumBlind = highStakeFloor();
    let stopped = loadSession().paused === true;
    let selectedId;
    let selectedAt = 0;
    let navigating = false;
    let selectionTimer;
    let refreshing = false;
    let refreshAttemptAt = 0;
    const tabs = new Map();
    let recoveredTabs = new Map();
    const canDiscoverTabs = !isTournament && typeof GM_getTabs === 'function';
    let scanPending = false;
    let scanReady = !canDiscoverTabs;
    let lastScanAt = -Infinity;
    const savedPending = loadSession().pendingTables;
    const pendingTables = new Map(canDiscoverTabs && Array.isArray(savedPending)
      ? savedPending.filter(entry => Array.isArray(entry) && validId(entry[0]) &&
        validId(entry[1]?.token) && Number.isFinite(entry[1].at)) : []);
    const attempted = new Set();
    const unavailableFull = new Set();
    const recentlyClosed = new Map();
    const canOpenTabs = typeof GM_openInTab === 'function' &&
      typeof GM_setValue === 'function' && typeof GM_getValue === 'function' &&
      typeof GM_deleteValue === 'function' && typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function';
    const unaffordable = new Set();
    panel.append(text, button);
    if (!isTournament) {
      try {
        const saved = Number(window.localStorage?.getItem(minimumBlindKey));
        if (Number.isSafeInteger(saved) && saved >= defaultMinimumBlind) minimumBlind = saved;
      } catch { /* Use the default if storage is unavailable. */ }
      const label = document.createElement('label');
      label.textContent = 'Minimum big blind ';
      label.style.cssText = 'display:block;margin-top:8px';
      const input = document.createElement('input');
      input.type = 'number';
      input.min = String(defaultMinimumBlind);
      input.step = '1';
      input.value = String(minimumBlind);
      input.style.width = '85px';
      input.addEventListener('input', () => {
        const value = Number(input.value);
        minimumBlind = Number.isSafeInteger(value) && value >= defaultMinimumBlind ? value : Infinity;
        selectedId = undefined;
        if (Number.isFinite(minimumBlind)) {
          try { window.localStorage?.setItem(minimumBlindKey, String(minimumBlind)); }
          catch { /* The live setting still applies in this tab. */ }
        }
        tick();
      });
      label.append(input);
      panel.append(label);
    }
    document.body.append(panel);
    function setStopped(next) {
      stopped = next;
      recovery.check(null);
      selectedId = undefined;
      if (stopped) text.textContent = 'Automatic entry paused.';
      button.textContent = stopped ? 'Resume automatic entry' : 'Pause automatic entry';
    }
    function confirmSelection(id, message) {
      if (selectedId !== id) {
        selectedId = id;
        selectedAt = Date.now();
        if (typeof window.setTimeout === 'function') {
          if (selectionTimer !== undefined) window.clearTimeout(selectionTimer);
          selectionTimer = window.setTimeout(() => {
            selectionTimer = undefined;
            tick();
          }, 3000);
        }
      }
      text.textContent = message + ' Escape pauses.';
      return Date.now() - selectedAt >= 3000;
    }
    function navigate(url) {
      navigating = true;
      window.location.assign(url);
    }
    function clearPending(id) {
      if (pendingTables.delete(id)) saveSession({ pendingTables: [...pendingTables] });
    }
    function recordTableExit(id, state) {
      if (state === 'close-ready' || state === 'leaving-empty' || state === 'no-slot') {
        attempted.delete(id);
        recentlyClosed.set(id, Date.now() + 45000);
      }
      if (state === 'no-slot') unavailableFull.add(id);
    }
    function discoverOpenTabs(now) {
      if (!canDiscoverTabs || scanPending || now - lastScanAt < 3000) return;
      scanPending = true;
      lastScanAt = now;
      GM_getTabs(records => {
        scanPending = false;
        if (!records || typeof records !== 'object') return;
        const next = new Map();
        for (const data of Object.values(records)) {
          const room = data?.[liveTabKey];
          if (!validId(room?.id)) continue;
          if (!next.get(room.id)?.token || room.token) next.set(room.id, room);
          if (room.token && pendingTables.get(room.id)?.token === room.token) clearPending(room.id);
        }
        for (const [id, room] of recoveredTabs) {
          if (next.has(id) || tabs.has(id) || !validId(room.token)) continue;
          const state = GM_getValue(reportKey(room.token));
          recordTableExit(id, state);
          if (state === 'unaffordable') attempted.add(id);
          GM_deleteValue(reportKey(room.token));
        }
        recoveredTabs = next;
        scanReady = true;
        tick();
      });
    }
    function updateTabs() {
      for (const [id, tab] of tabs) {
        const state = GM_getValue(reportKey(tab.token));
        const shouldClose = closedTableStates.has(state);
        if (shouldClose && !tab.handle.closed) tab.handle.close();
        if (tab.handle.closed || shouldClose) {
          tabs.delete(id);
          if (tab.listener !== undefined && typeof GM_removeValueChangeListener === 'function') {
            GM_removeValueChangeListener(tab.listener);
          }
          recordTableExit(id, state);
          clearPending(id);
          GM_deleteValue(launchKey(tab.token));
          GM_deleteValue(reportKey(tab.token));
        }
      }
    }
    function enterMultipleTables() {
      if (!scanReady) {
        text.textContent = 'Checking for table tabs that are already open.';
        return;
      }
      if ([...tabs.values()].some(tab => Date.now() - tab.openedAt < 30000 && !GM_getValue(reportKey(tab.token)))) {
        text.textContent = tabs.size + ' table tab(s). Waiting for the latest seat or waitlist request.';
        return;
      }
      if ([...tabs.values(), ...recoveredTabs.values()].some(tab => tab.token && GM_getValue(reportKey(tab.token)) === 'limit')) {
        setStopped(true);
        saveSession({ paused: true });
        text.textContent = 'Poker Patio reported a table or waitlist limit. Automatic entry paused.';
        return;
      }
      const rows = gameWindow.lobbyManager?.lobbyData?.loadedLobbyGames;
      const openSeats = new Set((rows || []).filter(row => row.playerCount < row.maxPlayerCount).map(row => row.roomId));
      const activeCount = new Set([...tabs.keys(), ...recoveredTabs.keys()]).size;
      const excluded = new Set([...attempted, ...recoveredTabs.keys()]);
      for (const [id, entry] of pendingTables) {
        const state = GM_getValue(reportKey(entry.token));
        if (closedTableStates.has(state)) {
          recordTableExit(id, state);
          if (state === 'unaffordable') attempted.add(id);
          clearPending(id);
          GM_deleteValue(launchKey(entry.token));
          GM_deleteValue(reportKey(entry.token));
          excluded.add(id);
        } else if (Date.now() - entry.at < entryTimeout) excluded.add(id);
        else clearPending(id);
      }
      for (const id of unavailableFull) if (!openSeats.has(id)) excluded.add(id);
      for (const [id, retryAfter] of recentlyClosed) {
        if (retryAfter > Date.now()) excluded.add(id);
        else recentlyClosed.delete(id);
      }
      const table = highestTable(rows, excluded, true, minimumBlind);
      if (!table) {
        selectedId = undefined;
        text.textContent = activeCount + ' table tab(s). Waiting for an untried active table at ' +
          minimumBlind.toLocaleString() + '+ big blind.';
        return;
      }
      const full = table.playerCount >= table.maxPlayerCount;
      if (!confirmSelection(table.roomId, (full ? 'Checking the waitlist at ' : 'Joining ') +
          table.name + ' (' + table.maxBet + ' big blind).')) return;
      const token = crypto.randomUUID();
      const at = Date.now();
      const route = '/pg?game=' + encodeURIComponent(table.roomId) + '&auto_seat=true#patio-launch=' + token;
      attempted.add(table.roomId);
      unavailableFull.delete(table.roomId);
      GM_setValue(launchKey(token), { id: table.roomId, at });
      try {
        const handle = GM_openInTab(window.location.origin + route, { active: false });
        if (!handle || typeof handle.close !== 'function') throw Error('No browser tab handle.');
        const tab = { handle, token, openedAt: at };
        tabs.set(table.roomId, tab);
        if (canDiscoverTabs) {
          pendingTables.set(table.roomId, { token, at });
          saveSession({ pendingTables: [...pendingTables] });
        }
        if (typeof GM_addValueChangeListener === 'function') {
          tab.listener = GM_addValueChangeListener(reportKey(token), (_key, _old, next) => {
            if (next !== undefined) tick();
          });
        }
        handle.onclose = () => {
          if (typeof queueMicrotask === 'function') queueMicrotask(tick);
        };
      } catch {
        GM_deleteValue(launchKey(token));
        setStopped(true);
        saveSession({ paused: true });
        text.textContent = 'Could not open the table tab. Automatic entry paused.';
      }
    }
    function enterRing(state) {
      if (['joined', 'opened-tab'].includes(state.ring?.phase)) {
        text.textContent = state.ring.phase === 'opened-tab'
          ? 'See the separate table tab. Open a fresh lobby tab to start again.'
          : 'Table exited. Use a new lobby tab to start automatic entry again.';
        return;
      }
      const table = highestTable(gameWindow.lobbyManager?.lobbyData?.loadedLobbyGames, state.ring?.skip, false, minimumBlind);
      if (!table) {
        selectedId = undefined;
        text.textContent = 'Waiting for an occupied table with an open seat at ' + minimumBlind.toLocaleString() + '+ big blind.';
        return;
      }
      if (!confirmSelection(table.roomId, 'Joining ' + table.name + ' at ' + table.maxBet + ' big blind.')) return;
      const ring = { id: table.roomId, phase: 'joining', at: Date.now() };
      const route = '/pg?game=' + encodeURIComponent(table.roomId) + '&auto_seat=true';
      if (saveSession({ ring })) navigate(route);
    }
    function enterTournament(state) {
      const rows = gameWindow.myPaginator?.paginationData?.loadedData;
      if (!Array.isArray(rows)) {
        text.textContent = 'Waiting for the tournament list.';
        return;
      }
      if (typeof gameWindow.AuthManager?.isUserLoggedIn !== 'function' ||
          !gameWindow.AuthManager.isUserLoggedIn()) {
        text.textContent = 'Sign in to enter High, Elite, or Royal events.';
        return;
      }
      const existing = rows.find(event => event.id === state.tournament?.id);
      if (state.tournament && ((existing?.isRegistered && ['registering', 'locked', 'running'].includes(existing.state)) ||
          (!existing?.isRegistered && Date.now() < (state.tournament.confirmUntil ?? 0)))) {
        if (existing?.isRegistered && tournamentUsesPlayChips(existing) && buyIn(existing) >= minimumTournamentBuyIn && ['locked', 'running'].includes(existing.state)) {
          if (saveSession({ tournament: { id: existing.id, buyIn: buyIn(existing), currencyType: 'chips' } }))
            navigate('/tournaments/play/' + encodeURIComponent(existing.id));
        } else {
          text.textContent = existing?.isRegistered ? 'Registered. Waiting for tournament seating.' :
            'Entry submitted. Waiting for Poker Patio to confirm.';
        }
        return;
      }
      const registered = rows.find(event => validId(event.id) && event.isRegistered && tournamentUsesPlayChips(event) &&
        buyIn(event) >= minimumTournamentBuyIn && ['registering', 'locked', 'running'].includes(event.state));
      if (registered && saveSession({ tournament: { id: registered.id, buyIn: buyIn(registered), currencyType: 'chips' } })) return;
      const event = highestTournament(rows.filter(event => !unaffordable.has(event.id)), Date.now());
      if (!event) {
        selectedId = undefined;
        text.textContent = 'Waiting for a High, Elite, or Royal event starting within 30 minutes.';
        return;
      }
      const id = event.id;
      if (!confirmSelection(id, 'Entering ' + event.label + ' for ' + entryCost(event).toLocaleString() + ' chips.')) return;
      const selector = '[data-tournament-id="' + id + '"]';
      const confirmation = document.querySelector('[data-action-type="confirm_register_tournament"]' + selector + ':not(.disabled)');
      if (confirmation) {
        const confirmUntil = Date.now() + 30000;
        if (saveSession({ tournament: { id, buyIn: buyIn(event), currencyType: 'chips', confirmUntil } })) confirmation.click();
        return;
      }
      const register = document.querySelector('[data-action-type="register_tournament"]' + selector + ':not(.disabled)');
      const row = document.querySelector('tr' + selector);
      if (register && (row?.classList.contains('selected-tournament-row') || !row)) register.click();
      else if (row && !row.classList.contains('selected-tournament-row')) row.click();
      else if (document.querySelector('[data-action-type="get_chips"]' + selector)) unaffordable.add(id);
      else text.textContent = 'Waiting for registration controls. The site may require login or more chips.';
    }
    setStopped(stopped);
    button.onclick = () => { setStopped(!stopped); saveSession({ paused: stopped }); tick(); };
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') { setStopped(true); saveSession({ paused: true }); }
    });
    const tick = () => {
      if (recovery.reloading) return;
      if (navigating) {
        recovery.check(null);
        return;
      }
      if (window.navigator?.onLine === false) {
        recovery.check(null);
        text.textContent = 'Offline. Waiting for the connection to return.';
        return;
      }
      let fault;
      try {
        const now = Date.now();
        if (!isTournament && canOpenTabs) {
          updateTabs();
          discoverOpenTabs(now);
        }
        if (stopped) return;
        const state = loadSession();
        if (isTournament) {
          if (!Array.isArray(gameWindow.myPaginator?.paginationData?.loadedData)) fault = 'Tournament list did not load.';
          enterTournament(state);
        } else {
          const manager = gameWindow.lobbyManager;
          const due = manager?.refreshData?.nextRefreshAtDateTime;
          if (!refreshing && Number.isFinite(due) && now > due + 15000 &&
              now - refreshAttemptAt > 15000 && typeof manager.refreshLobbyData === 'function') {
            refreshing = true;
            refreshAttemptAt = now;
            Promise.resolve().then(() => manager.refreshLobbyData()).catch(() => {}).finally(() => {
              refreshing = false;
              tick();
            });
          }
          if (!Array.isArray(manager?.lobbyData?.loadedLobbyGames)) fault = 'Table list did not load.';
          else if (Number.isFinite(due) && due > 0 && now - due > 15000) fault = 'Table list stopped updating.';
          else if (!scanReady || (scanPending && now - lastScanAt > 15000)) fault = 'Open table scan stopped responding.';
          if (fault) text.textContent = fault;
          else if (!Number.isFinite(minimumBlind)) text.textContent = 'Enter a whole number of at least ' + defaultMinimumBlind.toLocaleString() + ' for Minimum big blind.';
          else if (canOpenTabs && !state.ring?.id && state.ring?.phase !== 'reseating') enterMultipleTables();
          else enterRing(state);
        }
        if (gameWindow.AuthManager?.isUserLoggedIn?.() === false) fault = null;
      } catch (error) {
        fault = 'Lobby automation is stalled.';
        text.textContent = fault + ' ' + String(error.message || error);
      } finally {
        recovery.check(stopped || navigating ? null : fault);
      }
    };
    const lobbyRoot = document.querySelector?.(isTournament ? '.tournaments-table' : '.lobby-games-wrapper');
    if (lobbyRoot && typeof MutationObserver === 'function') {
      const observer = new MutationObserver(tick);
      observer.observe(lobbyRoot, { childList: true, subtree: true });
    }
    document.addEventListener('visibilitychange', tick);
    document.addEventListener('resume', tick);
    window.addEventListener?.('online', tick);
    setInterval(tick, 1000);
    tick();
  }
  const previousController = window.patioAutoplay;
  const handoff = previousController?.handoff?.();
  previousController?.destroy();
  let enabled = false;
  let lastTurn = handoff?.lastTurn ?? '';
  let pendingMove;
  let decisionTimer;
  let plannedTurn;
  let rangeHand;
  const preflopActions = new Map();
  const preflopPositions = new Map();
  const preflopRaiseLevels = new Map();
  const preflopRaiseAmounts = new Map();
  const preflopReraiseCalls = new Map();
  let preflopTurnSnapshot;
  const preflopSamples = new Map();
  const preflopReadsKey = 'patio-autoplay-preflop-reads-v1';
  const openingRatePriors = { headsUpButton: 0.38, headsUpBlind: 0.30, multiway: 0.20 };
  let observedHand;
  let observedTable;
  let observedGameNumber;
  const postflopStreets = ['flop', 'turn', 'river'];
  const streetBets = postflopStreets.map(() => new Map());
  const streetCalls = [new Map(), new Map()];
  const streetSamples = new Map();
  const riverDefenses = new Map();
  const riverMatches = new Map();
  const firstRiverCalls = new Map();
  const postflopReadsKey = 'patio-autoplay-postflop-reads-v1';
  let contributions;
  let contributionStreet;
  const readsKey = 'patio-autoplay-showdown-reads-v1';
  const panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;top:12px;left:12px;z-index:2147483647;background:#171d26;color:white;padding:12px;border:1px solid #607080;border-radius:8px;font:13px system-ui;max-width:270px';
  if (pagePath === '/lobbies' || pagePath === '/tournaments') {
    publishTableTab(null);
    const ring = loadSession().ring;
    // The site's departure callback returns a regular browser tab to /lobbies.
    if (pagePath === '/lobbies' && ring?.phase === 'closing' && ring.token && typeof GM_setValue === 'function') {
      GM_setValue(reportKey(ring.token), 'close-ready');
      saveSession({ ring: null, paused: true });
      panel.textContent = 'Left the empty table.';
      document.body.append(panel);
      window.close?.();
      return;
    }
    manageLobby(panel);
    return;
  }
  if (/^\/pg\/?$/.test(window.location?.pathname || '')) {
    panel.style.left = '50%';
    panel.style.transform = 'translateX(-50%)';
  }
  const button = document.createElement('button');
  button.textContent = 'Start autoplay (F8)';
  button.title = 'Poker Patio Equity Autoplay ' + displayVersion;
  const status = document.createElement('div');
  status.style.marginTop = '8px';
  const diagnostic = document.createElement('div');
  diagnostic.style.marginTop = '8px';
  diagnostic.textContent = displayVersion + ' loaded. Join a table or start autoplay.';
  const lastAction = document.createElement('div');
  lastAction.style.marginTop = '8px';
  lastAction.textContent = displayVersion + ' · no move sent yet';
  const lastPreflop = document.createElement('div');
  panel.append(button, diagnostic, status, lastAction, lastPreflop);
  const riverReport = document.createElement('div');
  const exportReview = document.createElement('button');
  const riverHistory = [];
  let reviewing;
  exportReview.textContent = 'Save river review';
  exportReview.title = 'Download up to 500 completed rivers from this tab, including your cards. Reload clears the review.';
  exportReview.hidden = true;
  exportReview.onclick = downloadReview;
  panel.append(riverReport, exportReview);
  document.body.append(panel);
  const params = new URLSearchParams(window.location?.search || '');
  const roomId = params.get('game');
  const launchToken = /^#patio-launch=([a-f0-9-]+)$/.exec(window.location?.hash || '')?.[1];
  if (pagePath === '/pg' && validId(roomId) && launchToken &&
      typeof GM_getValue === 'function' && typeof GM_deleteValue === 'function') {
    const launch = GM_getValue(launchKey(launchToken));
    if (launch?.id === roomId &&
        Date.now() - launch.at >= 0 && Date.now() - launch.at < entryTimeout &&
        saveSession({ ring: { id: roomId, phase: 'joining', at: launch.at, token: launchToken }, paused: false })) {
      GM_deleteValue(launchKey(launchToken));
      window.history?.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    }
  }
  const session = loadSession();
  const managedRing = pagePath === '/pg' && session.ring?.id && session.ring.id === roomId;
  const reportToken = managedRing && session.ring.token;
  publishTableTab(pagePath === '/pg' && validId(roomId) ? { id: roomId, token: reportToken || undefined } : null);
  const tournamentId = session.tournament?.id;
  const tablePath = validId(roomId) ? pagePath + ':' + roomId :
    pagePath.startsWith('/tournaments/play/') ? pagePath : undefined;
  const legacyReload = tablePath && !session.tablePath && !session.ring && session.paused === false &&
    window.performance?.getEntriesByType?.('navigation')?.[0]?.type === 'reload';
  let submittedTurn = session.submittedTurn?.table === tablePath ? session.submittedTurn : undefined;
  const recovery = createRecovery(tablePath, diagnostic, freezeGame);
  let observedActiveTurn;
  let observedActiveTurnAt;
  let everSeated = session.ring?.phase === 'joined';
  let aloneSince;
  let emptyCheckTimer;
  let exitRequested = false;
  let exitSentAt;
  let seatChoice;
  let seatPromptAt;
  let seatRequested = false;
  let acknowledgedBust;
  let waitlistRetryAt = 0;
  let lastSeenOnWaitlist;
  let heldFundedSeat = false;
  const previousRefill = session.refill?.id === roomId ? session.refill : undefined;
  let refillSeat = previousRefill?.seat;
  let fundedStack = previousRefill?.funded;
  let refillStackBefore = previousRefill?.pending;
  let refillSentAt = previousRefill?.sentAt;
  let refillDeclined = previousRefill?.declined === true;
  let rebuyOpenedAt;
  let rebuyReceiptPending = false;
  let awayReturnRequested = false;
  let reported;
  function reportTable(state) {
    if (reportToken && reported !== state && typeof GM_setValue === 'function') {
      GM_setValue(reportKey(reportToken), state);
      reported = state;
      if (state === 'unaffordable' || state === 'no-slot') window.close?.();
    }
  }
  function toggle(value) {
    enabled = value;
    cancelPendingMove();
    cancelEmptyCheck();
    plannedTurn = undefined;
    resetRecovery();
    button.textContent = enabled ? 'Stop autoplay (F8)' : 'Start autoplay (F8)';
    diagnostic.textContent = enabled ? 'Checking table…' : 'Stopped.';
  }
  function cancelPendingMove() {
    pendingMove = undefined;
    if (decisionTimer !== undefined) {
      window.clearTimeout(decisionTimer);
      decisionTimer = undefined;
    }
  }
  function armPendingMove() {
    if (!pendingMove || decisionTimer !== undefined || typeof window.setTimeout !== 'function') return;
    decisionTimer = window.setTimeout(() => {
      decisionTimer = undefined;
      tick();
    }, Math.max(1, Math.ceil(pendingMove.submitAt - performance.now())));
  }
  function cancelEmptyCheck() {
    aloneSince = undefined;
    if (emptyCheckTimer !== undefined) {
      window.clearTimeout(emptyCheckTimer);
      emptyCheckTimer = undefined;
    }
  }
  function setPlaying(next) {
    saveSession({ paused: !next, tablePath });
    toggle(next);
    if (next) recheckGame();
  }
  button.onclick = () => setPlaying(!enabled);
  function hotkey(event) {
    if (event.repeat) return;
    if (event.key === 'Escape') setPlaying(false);
    if (event.key === 'F8') { event.preventDefault(); setPlaying(!enabled); }
  }
  document.addEventListener('keydown', hotkey);
  function visibleControl(element) {
    return element && element.getClientRects().length > 0 &&
      !element.closest('[hidden], [aria-hidden="true"]');
  }
  function activateSeatControl(element) {
    const view = element.ownerDocument.defaultView;
    const box = element.getBoundingClientRect();
    const event = new view.MouseEvent('mousedown', {
      view, bubbles: true, cancelable: true, button: 0, buttons: 1,
      clientX: box.left + box.width / 2, clientY: box.top + box.height / 2,
    });
    // The desktop table delegates its actions on mousedown rather than click.
    if (event.which === 1) element.dispatchEvent(event);
    else {
      const jQuery = gameWindow.jQuery;
      if (!jQuery?.Event) throw Error('The table seat control could not be activated.');
      jQuery(element).trigger(jQuery.Event('mousedown', { which: 1, originalEvent: event }));
    }
    if (element.isConnected) {
      element.dispatchEvent(new view.MouseEvent('mouseup', {
        view, bubbles: true, cancelable: true, button: 0,
        clientX: box.left + box.width / 2, clientY: box.top + box.height / 2,
      }));
    }
  }
  function waitForSeat(gm) {
    if (pagePath !== '/pg' || gm?.state?.tournamentId || !gm?.playerData?.id ||
        !Array.isArray(gm.state?.players) || !gm.state.roomStatus) return false;
    const own = gm.state.players.find(player => player.authUserId === gm.playerData.id);
    if (own && seatedStates.has(own.playState)) {
      acknowledgedBust = undefined;
      lastSeenOnWaitlist = undefined;
      reportTable('seated');
      return false;
    }
    if (gm.state.waitlist?.some(entry => entry.userId === gm.playerData.id)) {
      lastSeenOnWaitlist = Date.now();
      reportTable('waitlisted');
      diagnostic.textContent = 'On Poker Patio’s waitlist. Waiting for a seat.';
      return true;
    }
    if (own) {
      diagnostic.textContent = 'Waiting for Poker Patio to confirm the seat.';
      return true;
    }
    if (lastSeenOnWaitlist !== undefined) {
      if (Date.now() - lastSeenOnWaitlist < 3000) {
        diagnostic.textContent = 'Waiting for Poker Patio to update your seat after the waitlist.';
        return true;
      }
      lastSeenOnWaitlist = undefined;
      seatChoice = undefined;
      seatRequested = false;
    }
    const popups = [...document.querySelectorAll('.popup-holder[data-type]')].filter(visibleControl);
    const buyInPopup = popups.find(popup => popup.dataset.type === 'chips_buy_in');
    const error = popups.find(popup => popup.dataset.type === 'generic_notification');
    const message = error?.querySelector('p')?.textContent?.trim().replace(/\s+/g, ' ');
    if (message && /^You (?:were|have been) (?:unseated|seated out|sat out) because you (?:ran out of (?:stack|chips)|lost (?:all (?:of )?your chips|it all))[.!](?: Request a seat again if you want to continue playing\.)?$/i.test(message)) {
      if (acknowledgedBust === error || popups.length !== 1 || gm.state.roomStatus === 'paused' ||
          gm.state.gameBreak || gm.tableUsesChips?.() !== true || gm.data?.thisPlayerWasKicked ||
          gm.data?.thisPlayerExistingLobby || exitRequested) return true;
      const close = [...error.querySelectorAll('[data-action-type="close_popup"]:not(.disabled):not(.disabled-click)')]
        .find(button => visibleControl(button) && /^(?:continue|okay)$/i.test(button.textContent.trim()));
      if (close) {
        cancelPendingMove();
        acknowledgedBust = error;
        seatChoice = undefined;
        seatRequested = false;
        waitlistRetryAt = 0;
        activateSeatControl(close);
        diagnostic.textContent = 'Out of chips. Requesting another seat at this table.';
      }
      return true;
    }
    acknowledgedBust = undefined;
    if (error && seatChoice === 'waitlist' && /waitlist.{0,18}(?:is (?:currently )?full|has filled)|(?:full|filled).{0,12}waitlist/i.test(error.textContent)) {
      const close = error.querySelector('[data-action-type="close_popup"]');
      if (visibleControl(close)) {
        waitlistRetryAt = Date.now() + 5000;
        seatChoice = undefined;
        seatRequested = false;
        activateSeatControl(close);
      }
      reportTable('waiting-slot');
      diagnostic.textContent = 'Waitlist is full. Waiting for an opening.';
      return true;
    }
    if (error && /(?:too many|maximum number of).{0,18}(?:tables|waitlists)|(?:table|waitlist) limit/i.test(error.textContent)) {
      reportTable('limit');
      diagnostic.textContent = 'Poker Patio did not allow another table or waitlist.';
      return true;
    }
    if (seatRequested) {
      diagnostic.textContent = 'Waiting for Poker Patio to confirm your seat or waitlist entry.';
      return true;
    }
    if (buyInPopup && !seatChoice) {
      // auto_seat can open a seat or waitlist dialog before the first table tick.
      const offered = [...buyInPopup.querySelectorAll('[data-action-type="buy_in"]:not(.disabled):not(.disabled-click),[data-action-type="join_waitlist"]:not(.disabled):not(.disabled-click)')]
        .filter(visibleControl);
      if (offered.length === 1) seatChoice = offered[0].dataset.actionType === 'join_waitlist' ? 'waitlist' : offered[0].dataset.posType;
    }
    if (buyInPopup && seatChoice) {
      const queuing = seatChoice === 'waitlist';
      const action = queuing ? 'join_waitlist' : 'buy_in';
      const join = [...buyInPopup.querySelectorAll('[data-action-type="' + action + '"]:not(.disabled):not(.disabled-click)')]
        .find(element => (queuing || element.dataset.posType === seatChoice) && visibleControl(element));
      const insufficient = buyInPopup.classList.contains('not-enough-chips') || /not enough chips/i.test(buyInPopup.textContent);
      if (!join || insufficient) {
        if (insufficient) reportTable('unaffordable');
        diagnostic.textContent = 'Join Table unavailable. Check the buy-in or chip balance.';
        return true;
      }
      seatRequested = true;
      activateSeatControl(join);
      diagnostic.textContent = (queuing ? 'Waitlist entry' : 'Seat') + ' requested at the displayed buy-in.';
      return true;
    }
    if (popups.length || (seatChoice && Date.now() - seatPromptAt < 5000)) {
      diagnostic.textContent = 'Waiting for the seat dialog. Check the table for a prompt.';
      return true;
    }
    if (Date.now() < waitlistRetryAt) {
      diagnostic.textContent = 'Waiting to check for a waitlist opening.';
      return true;
    }
    const candidates = document.querySelectorAll('.player[data-pos-type] .join-seat[data-action-type="request_seat_join"]:not(.disabled):not(.disabled-click)');
    const control = [...candidates].find(visibleControl);
    if (control) {
      seatChoice = control.closest('.player[data-pos-type]').dataset.posType;
      seatPromptAt = Date.now();
      activateSeatControl(control);
      diagnostic.textContent = 'Opening the buy-in for an available seat.';
    } else {
      const trigger = [...document.querySelectorAll('[data-action-type="attempt_join_waitlist"]:not(.disabled):not(.disabled-click)')]
        .find(visibleControl);
      if (trigger) {
        seatChoice = 'waitlist';
        seatPromptAt = Date.now();
        activateSeatControl(trigger);
        diagnostic.textContent = 'Opening the waitlist buy-in.';
      } else {
        if (gm.room?.areAllSeatsFilled?.()) {
          if (gm.room.roomHasAWaitList?.() === false) reportTable('no-slot');
          else if (gm.room.waitlistIsFilled?.()) reportTable('waiting-slot');
        }
        diagnostic.textContent = 'Waiting for an open seat or waitlist slot.';
      }
    }
    return true;
  }
  function waitForRebuy(gm) {
    if (pagePath !== '/pg' || gm?.state?.tournamentId || !gm?.playerData?.id ||
        !Array.isArray(gm.state?.players) || typeof gm.tableUsesChips !== 'function' ||
        !gm.tableUsesChips() || gm.data?.thisPlayerExistingLobby || gm.data?.thisPlayerWasKicked) return false;
    const own = gm.state.players.find(player => player.authUserId === gm.playerData.id);
    if (!own && heldFundedSeat && gm.sceneFullyPrepared === true) {
      heldFundedSeat = false;
      rebuyOpenedAt = undefined;
      refillSeat = fundedStack = refillStackBefore = undefined;
      refillSentAt = undefined;
      refillDeclined = false;
      saveSession({ refill: null });
      seatChoice = undefined;
      seatRequested = false;
    }
    if (!own || !Number.isFinite(own.stack) || own.stack < 0 ||
        !(seatedStates.has(own.playState) || own.playState === 'bankrupted')) return false;
    heldFundedSeat = true;
    const street = gm.stage?.getStageType?.(gm.stage.currentStageID);
    const settled = street === 'showdown' && gm.data?.forceDisplayTotalPotAsZero === true;
    const liveHand = gm.state.gameStatus === 'started' && !settled && own.playState !== 'bankrupted' &&
      (own.totalBetsMade > 0 || ['set_blinds', 'deal_hands', 'pre_flop', 'flop', 'turn', 'river', 'showdown'].includes(street));
    const seat = gm.playerData.id + '/' + (own.id ?? own.posType ?? 'seat');
    const saveFunding = () => saveSession({ refill: { id: roomId, seat, funded: fundedStack,
      pending: refillStackBefore, sentAt: refillSentAt, declined: refillDeclined } });
    if (seat !== refillSeat) {
      refillSeat = seat;
      fundedStack = refillStackBefore = rebuyOpenedAt = undefined;
      refillSentAt = undefined;
      refillDeclined = false;
      saveFunding();
    }
    if (refillStackBefore !== undefined && own.stack > refillStackBefore) {
      fundedStack = own.stack + (liveHand ? Math.max(0, own.totalBetsMade || 0) : 0);
      refillStackBefore = rebuyOpenedAt = undefined;
      refillSentAt = undefined;
      refillDeclined = false;
      rebuyReceiptPending = true;
      saveFunding();
    } else if (!(fundedStack > 0) && own.stack > 0) {
      fundedStack = own.stack + (liveHand ? Math.max(0, own.totalBetsMade || 0) : 0);
      saveFunding();
    }
    if (rebuyReceiptPending) {
      const receipt = [...document.querySelectorAll('.popup-holder[data-type="generic_notification"]')]
        .find(popup => visibleControl(popup) && /\bchips were added!\s*okay\b/i.test(popup.textContent));
      const close = receipt?.querySelector('[data-action-type="close_popup"]');
      if (visibleControl(close)) {
        rebuyReceiptPending = false;
        activateSeatControl(close);
      }
    }
    if (own.stack > 0 && own.stack > fundedStack * 0.5 && refillStackBefore === undefined) {
      if (refillDeclined) {
        refillDeclined = false;
        saveFunding();
      }
      return false;
    }
    if (gm.state.roomStatus === 'paused' || gm.state.gameBreak || liveHand) {
      return own.stack === 0;
    }
    if (refillDeclined) return false;
    const popups = [...document.querySelectorAll('.popup-holder[data-type]')].filter(visibleControl);
    const dialog = popups.find(popup => popup.dataset.type === 'chips_buy_in');
    const confirm = dialog && [...dialog.querySelectorAll('[data-action-type="add_chips"]:not(.disabled):not(.disabled-click)')]
      .find(visibleControl);
    const rejected = refillStackBefore !== undefined && popups.find(popup => popup.dataset.type === 'generic_notification' &&
      /\berror adding chips\b/i.test(popup.textContent));
    const blocked = (rebuyOpenedAt !== undefined || confirm) && dialog &&
      (dialog.matches('.not-enough-chips,.chips-already-maxed') || dialog.querySelector('.not-enough-chips,.chips-already-maxed'));
    if (rejected || blocked) {
      refillDeclined = true;
      refillStackBefore = refillSentAt = rebuyOpenedAt = undefined;
      saveFunding();
      const close = (rejected || dialog).querySelector('[data-action-type="close_popup"]');
      if (visibleControl(close)) activateSeatControl(close);
      diagnostic.textContent = 'Poker Patio declined the refill. Automatic refill waits for the stack to recover.';
      return false;
    }
    if (refillStackBefore !== undefined) {
      const delayed = Number.isFinite(refillSentAt) && Date.now() - refillSentAt > 15000;
      diagnostic.textContent = delayed ? 'Still waiting for refill confirmation.' :
        'Refill submitted. Waiting for Poker Patio to update your stack.';
      return own.stack === 0;
    } else if (confirm) {
      cancelPendingMove();
      refillStackBefore = own.stack;
      refillSentAt = Date.now();
      saveFunding();
      activateSeatControl(confirm);
      diagnostic.textContent = 'Refill submitted at the displayed virtual-chip amount.';
    } else if (popups.length || (rebuyOpenedAt !== undefined && Date.now() - rebuyOpenedAt < 5000)) {
      diagnostic.textContent = 'Waiting for an enabled Add Chips confirmation.';
    } else {
      const add = [...document.querySelectorAll('[data-action-type="add_chips_popup"]:not(.disabled):not(.disabled-click)')]
        .find(visibleControl);
      if (add) {
        cancelPendingMove();
        rebuyOpenedAt = Date.now();
        activateSeatControl(add);
      }
      diagnostic.textContent = add ? 'Opening the table’s virtual-chip refill.' : 'Waiting for a table refill control.';
    }
    return true;
  }
  function reseatIfEmpty(gm) {
    if (!managedRing || exitRequested || !gm?.playerData?.id || !Array.isArray(gm.state?.players)) return false;
    const players = gm.state.players.filter(player => seatedStates.has(player.playState));
    const seated = players.some(player => player.authUserId === gm.playerData.id);
    const otherPlayers = players.some(player => player.authUserId !== gm.playerData.id);
    if (!seated && (!reportToken || gm.room?.isInRoomId !== roomId || !gm.state.roomStatus)) return false;
    if (seated && !everSeated) {
      everSeated = true;
      saveSession({ ring: { ...session.ring, phase: 'joined' } });
    }
    if (otherPlayers) {
      cancelEmptyCheck();
      return false;
    }
    if (aloneSince === undefined) {
      aloneSince = Date.now();
      if (typeof window.setTimeout === 'function') {
        emptyCheckTimer = window.setTimeout(() => {
          emptyCheckTimer = undefined;
          tick();
        }, 12000);
      }
    }
    if (Date.now() - aloneSince < 12000 || typeof gm.player?.exitLobby !== 'function') return false;
    const ring = reportToken ? { ...session.ring, phase: 'closing' } :
      { phase: 'reseating', skip: session.ring.id };
    if (!saveSession({ ring })) return false;
    exitRequested = true;
    exitSentAt = Date.now();
    reportTable('leaving-empty');
    gm.player.exitLobby();
    diagnostic.textContent = reportToken ? 'Table emptied. Leaving before closing this tab.' :
      'Table emptied. Returning to the lobby for another table.';
    return true;
  }
  function waitForAway(gm) {
    const own = gm?.state?.players?.find(player => player.authUserId === gm.playerData?.id);
    if (!own || (own.playState !== 'away' && !own.pendingSetAway)) {
      awayReturnRequested = false;
      return false;
    }
    cancelPendingMove();
    if (gm.state.roomStatus === 'paused' || gm.state.gameBreak) {
      diagnostic.textContent = 'Your seat is away. Waiting for the table pause to end.';
      return true;
    }
    const control = [...document.querySelectorAll('[data-action-type="set_away_off"]:not(.disabled):not(.disabled-click)')]
        .find(visibleControl);
    if (control && !awayReturnRequested) {
      awayReturnRequested = true;
      activateSeatControl(control);
    }
    diagnostic.textContent = awayReturnRequested ? 'Return requested. Waiting for your seat to become active.' :
      'Your seat is away. Use Poker Patio’s I’m Back button when available.';
    return true;
  }
  function key(gm) {
    return [gm.state.gameNumber, gm.stage.currentStageID, gm.state.tableData.activeTurnStartedAtTime, gm.playerTurn.player?.id, gm.playerTurn.player?.turnsMadeThisStage].join('/');
  }
  function submittedTurnIdentity(gm) {
    const player = gm.playerTurn.player;
    const state = gm.state;
    if (!Number.isInteger(state.gameNumber) || !Number.isInteger(gm.stage.currentStageID) ||
        player.id === undefined || !Number.isInteger(player.turnsMadeThisStage) ||
        !Number.isFinite(player.totalStageBetsMade)) return undefined;
    // The local turn clock uses performance.now() and starts again on reload.
    return JSON.stringify([state.gameNumber, gm.stage.currentStageID, player.id, player.turnsMadeThisStage,
      player.totalStageBetsMade, state.tableData.totalRaisesDone]);
  }
  function tableClientWaiting(gm) {
    if (!gm) return 'Poker Patio game client not detected.';
    if (gm.sceneFullyPrepared === false || typeof gm.player?.performAction !== 'function' ||
        typeof gm.handsEvaluator?.evaluatePlayerHand !== 'function' ||
        typeof gm.cards?.getCardsByUniqueIDs !== 'function' ||
        typeof gm.game?.isThisPlayer !== 'function' ||
        typeof gm.playerTurn?.getPlayerTurnBetLimits !== 'function' ||
        !gm.state?.tableData || !gm.stage) return 'Waiting for the table to finish loading.';
    return '';
  }
  function waitingReason(gm) {
    const loading = tableClientWaiting(gm);
    if (loading) return loading;
    const player = gm.playerTurn.player;
    if (gm.state.roomStatus === 'paused') return 'Poker Patio paused the table.';
    if (gm.state.gameBreak) return 'Poker Patio is on a table break.';
    if (!player || !gm.game.isThisPlayer(player) || player.playState !== 'playing') return 'Waiting for your seated turn.';
    if (!gm.domRefs?.$gameContent?.hasClass('this-player-turn')) return 'Waiting for Poker Patio to open your action controls.';
    if (gm.paused && !(gm.state.roomStatus === 'playing' && gm.state.gameStatus === 'started')) {
      return 'Waiting for the table to start or sync.';
    }
    if (gm.playerTurn.playerTurnActionTaken) return 'Waiting for the table to process your move.';
    return '';
  }
  function ready(gm) {
    return !waitingReason(gm);
  }
  function resetRecovery() {
    observedActiveTurn = observedActiveTurnAt = undefined;
    recovery.check(null);
  }
  function tableRecoveryIssue(gm) {
    const connection = gm?.roomConnectionManager;
    const status = connection?.status;
    const online = window.navigator?.onLine;
    if (online === false || (status === 'offline_wait' && online !== true)) {
      return { message: 'Offline. Waiting for the connection to return.', suspend: true };
    }
    if (status === 'unauthorized') return { message: 'Poker Patio requires sign-in.', suspend: true };
    if (gm?.data?.thisPlayerExistingLobby || gm?.data?.thisPlayerWasKicked || connection?.getTerminalReasonForCurrentTarget?.()) {
      return { message: 'Waiting for Poker Patio to leave this table.', suspend: true };
    }
    if (['failed', 'disconnected', 'offline_wait', 'reconnecting', 'retry_wait', 'resolving', 'connecting', 'authenticating',
      'authenticated', 'joining', 'syncing'].includes(status) || connection?.socket?.connected === false) {
      return { message: 'Poker Patio has not reconnected.', grace: 60000 };
    }
    const loading = tableClientWaiting(gm);
    if (loading) return { message: loading, loading: true };
    const players = gm.state.players;
    const activeHand = gm.state.roomStatus === 'playing' && gm.state.gameStatus === 'started' && !gm.state.gameBreak &&
      players?.some(player => player.authUserId === gm.playerData?.id && seatedStates.has(player.playState)) &&
      players.filter(player => seatedStates.has(player.playState)).length > 1;
    const current = activeHand ? key(gm) : undefined;
    const now = Date.now();
    if (current !== observedActiveTurn) {
      observedActiveTurn = current;
      observedActiveTurnAt = now;
    }
    if (current && now - observedActiveTurnAt >= 120000) {
      const clock = turnClock(gm);
      if (!clock || now - observedActiveTurnAt >= clock.elapsed + clock.remaining + 30000) {
        return { message: 'The active hand stopped advancing.', grace: 0 };
      }
    }
    return undefined;
  }
  function compare(a, b, evaluator) {
    const rating = a.winRating - b.winRating;
    return rating || (evaluator.winTypes[a.winType].evaluateKickerCard ? a.kickerRating - b.kickerRating : 0);
  }
  function positionOf(gm, player) {
    const { dealerSeatPos, smallBlindSeatPos, bigBlindSeatPos, players } = gm.state;
    if (!player.posType || !dealerSeatPos) return undefined;
    if (player.posType === dealerSeatPos) return dealerSeatPos === smallBlindSeatPos ? 'BTN/SB' : 'BTN';
    if (player.posType === smallBlindSeatPos) return 'SB';
    if (player.posType === bigBlindSeatPos) return 'BB';
    const seats = gm.game.getPlayerPositions?.();
    const buttonSeat = seats?.indexOf(dealerSeatPos) ?? -1;
    if (buttonSeat < 0) return undefined;
    const occupied = new Set(players.filter(p => p.playState === 'playing' || p.playState === 'folded').map(p => p.posType));
    const ordered = seats.slice(buttonSeat + 1).concat(seats.slice(0, buttonSeat))
      .filter(seat => occupied.has(seat) && seat !== smallBlindSeatPos && seat !== bigBlindSeatPos);
    const index = ordered.indexOf(player.posType);
    if (index < 0) return undefined;
    if (index === ordered.length - 1) return 'CO';
    if (index === ordered.length - 2) return 'HJ';
    return index === 0 ? 'UTG' : 'MP';
  }
  // Use the same open size across the whole range in the same public spot.
  function openingTarget(position, limpers, blind) {
    const inBlind = position === 'SB' || position === 'BB';
    const late = position === 'CO' || position === 'BTN' || position === 'BTN/SB';
    const multiple = limpers ? Math.min(6, 3 + limpers * (inBlind ? 1 : 0.75)) :
      inBlind ? 3 : late ? 2.3 : 2.5;
    return Math.round(blind * multiple);
  }
  function premiumPreflop(gm, player, opponents, hole, limits, blind, insufficient = false) {
    const [a, b] = hole;
    const aces = a.value === 'A' && b.value === 'A';
    const kings = a.value === 'K' && b.value === 'K';
    const queens = a.value === 'Q' && b.value === 'Q';
    const aceKing = ['AK', 'KA'].includes(a.value + b.value);
    if (!aces && !kings && !queens && !aceKing) return undefined;
    const standardOpenOnly = queens || (aceKing && a.suite !== b.suite);

    const call = limits.min_bet;
    const level = player.totalStageBetsMade + call;
    const raises = gm.state.tableData.totalRaisesDone || (level > blind ? 1 : 0);
    const passive = { type: call > 0 ? 'call' : 'check', data: {}, preflop: 'premium continuation' };
    // QQ and offsuit AK continue against an ordinary single open. Use the
    // actual price, even when a short stack caps our displayed call amount.
    if (standardOpenOnly && (raises > 1 || level > 4 * blind ||
        opponents.some(p => p.totalStageBetsMade > 4 * blind))) return undefined;
    // Keep priced calls and raises for these hands. Only replace a fold.
    if (standardOpenOnly && raises === 1 && !insufficient) return { ...passive, preferModel: true };
    // Keep very large opens and reraises against AKs in the range model.
    if (!aces && raises > 0) {
      if (raises !== 1 || level > (kings ? 10 : 5) * blind) {
        if (raises === 1 && level <= 10 * blind && call <= 0.15 * player.stack) return passive;
        return undefined;
      }
      if (!opponents.some(p => p.totalStageBetsMade === level && p.stack > 0)) return passive;
    }
    const minimum = Math.ceil(limits.min_raise);
    const cover = Math.max(0, ...opponents.map(p => effectiveStackAfterCall(player, p, call)));
    const maximum = Math.floor(Math.min(player.stack - call, limits.max_raise, Math.max(minimum, cover)));
    if (!(minimum > 0 && cover > 0 && maximum >= minimum) || !gm.game.canPlayerRaise(player)) return passive;

    const callers = opponents.filter(p => p.thisStageActionDone === 'call' &&
      p.totalStageBetsMade === level && p.stack > 0).length;
    const inPosition = opponents.every(p => p.stack === 0 || hasPostflopPosition(gm, player, p));
    let target, preflop;
    if (raises === 0) {
      const limpers = opponents.filter(p => p.thisStageActionDone === 'call').length;
      target = openingTarget(positionOf(gm, player), limpers, blind);
      preflop = callers ? 'premium isolation' : 'premium open';
    } else if (raises === 1) {
      target = level * ((inPosition ? 3 : 4) + callers);
      // A large squeeze or short-stack commitment still needs the normal
      // model to justify raising. Do not let a timeout fold the hand.
      if (standardOpenOnly && target > 0.25 * (player.stack + player.totalStageBetsMade)) {
        return passive;
      }
      preflop = callers ? 'premium squeeze' : 'premium three-bet';
    } else {
      target = level * ((inPosition ? 2.2 : 2.5) + callers);
      preflop = 'aces reraise';
    }
    // Avoid leaving a token stack behind when a normal premium raise is nearly all-in.
    const intended = Math.max(minimum, Math.round(target) - level);
    const increment = Math.min(maximum, maximum - intended <= blind ? maximum : intended);
    return { type: 'raise', data: { raiseAmount: call + increment }, preflop };
  }
  function preflopAdjustment(gm, player, opponents, hole, limits, position, roll = 0.5) {
    const blind = gm.state.gameSettings.big_blind;
    if (!position || !Number.isFinite(blind) || blind <= 0 ||
        gm.state.tableData.totalRaisesDone !== 0 || limits.min_bet > blind) return undefined;
    const facesBlind = limits.min_bet > 0;
    const cover = Math.max(0, ...opponents.map(p => p.stack || 0));
    const deep = Math.min(player.stack, cover) / blind;
    const rank = { A: 14, K: 13, Q: 12, J: 11 };
    const [high, low] = hole.map(card => rank[card.value] || Number(card.value)).sort((a, b) => b - a);
    const paired = high === low;
    const suited = hole[0].suite === hole[1].suite;
    const limpers = opponents.filter(p => p.thisStageActionDone === 'call').length;
    const late = ['CO', 'BTN', 'BTN/SB'].includes(position);
    const premium = (paired && high >= 10) || (high === 14 && low >= 12);
    const lateBroadway = high >= 13 && low >= 11;
    const lateSuited = suited && (high === 14 || (high >= 8 && high - low <= 2));
    const openRanges = {
      UTG: [7, 12, 10, 12, 11, 12], MP: [6, 11, 9, 11, 10, 12],
      HJ: [5, 10, 7, 10, 9, 11], CO: [3, 9, 4, 9, 8, 10],
      BTN: [2, 7, 2, 7, 7, 9], 'BTN/SB': [2, 5, 2, 6, 6, 8],
      SB: [4, 9, 5, 9, 8, 10],
    };
    const range = openRanges[position];
    let firstIn = false;
    if (range && limpers === 0) {
      const [pair, ace, suitedAce, suitedKing, connector, offsuitBroadway] = range;
      firstIn = (paired && high >= pair) ||
        (high === 14 && low >= (suited ? suitedAce : ace)) ||
        (high === 13 && low >= (suited ? suitedKing : offsuitBroadway)) ||
        (suited && high - low === 1 && high >= connector) ||
        (suited && high >= 11 && low >= (position === 'UTG' ? 10 : 9)) ||
        (late && high >= 11 && low >= offsuitBroadway);
      // In an unopened late seat the blind price assumes a showdown against
      // everyone. Allow positional steals and speculative hands with room to play.
      if (position === 'BTN' && deep >= 20) {
        firstIn ||= high === 14 || (high === 13 && (suited || low >= 8)) ||
          (suited && ((high >= 12 && low >= 5) || (high >= 9 && high - low <= 3) ||
            (high >= 6 && high - low <= 2))) || (high >= 10 && low >= 9);
      } else if (position === 'CO' && deep >= 20) {
        firstIn ||= (suited && (high === 14 || (high >= 12 && low >= 8) ||
          (high >= 7 && high - low <= 2))) || (high === 14 && low >= 8);
      }
    }
    const legalRaise = limits.min_raise > 0 && gm.game.canPlayerRaise(player) && opponents.some(p => p.stack > 0);
    const cap = Math.min(limits.max_raise, Math.max(0, player.stack - limits.min_bet));
    if (legalRaise && cap >= limits.min_raise && deep >= 10 &&
        (firstIn || premium || (late && (lateBroadway || (limpers === 1 && (paired || lateSuited)))))) {
      const total = openingTarget(position, limpers, blind);
      const extra = total - (player.totalStageBetsMade ?? player.totalBetsMade ?? 0) - limits.min_bet;
      const raiseAmount = limits.min_bet + Math.min(cap, Math.max(limits.min_raise, Math.round(extra)));
      return { type: 'raise', data: { raiseAmount }, preflop: limpers ? 'isolation raise' : 'position-based open' };
    }
    if (legalRaise && cap >= limits.min_raise && deep < 10 && limpers === 0 &&
        (premium || (late && ((paired && high >= 7) || (high === 14 && low >= 10))))) {
      const effective = Math.max(...opponents.map(p => p.stack));
      const increment = Math.min(cap, effective);
      if (increment >= limits.min_raise) {
        return { type: 'raise', data: { raiseAmount: limits.min_bet + increment }, preflop: 'short-stack open' };
      }
    }
    if (facesBlind && late && limpers > 0 && (lateBroadway || premium) && deep >= 7) {
      return { type: 'call', data: {}, preflop: 'cheap call behind limpers' };
    }
    return undefined;
  }
  function startingWeight(cards, action, position, profile, raiseLevel, reraiseCallRatio) {
    if (!action) return 1;
    const ranks = { A: 14, K: 13, Q: 12, J: 11 };
    const [a, b] = cards.map(c => ranks[c.value] || Number(c.value)).sort((x, y) => y - x);
    const paired = a === b;
    const suited = cards[0].suite === cards[1].suite;
    const premium = (paired && a >= 10) || (a === 14 && b >= 12);
    const playable = paired || (a >= 12 && b >= 10) || (suited && (a === 14 || (a - b <= 2 && b >= 6)));
    const late = ['BTN', 'CO', 'BTN/SB'].includes(position);
    let weight = playable ? 1 : 0.3;
    if (action === 'call_raise') {
      const trap = (paired && a >= 13) || (suited && a === 14 && b === 13);
      const strongCall = premium || (paired && a >= 6) || (suited && a >= 12 && b >= 10);
      const speculative = paired || (suited && a >= 8 && a - b === 1);
      const wider = late || position === 'BB';
      weight = trap ? 0.42 : strongCall ? 0.85 : speculative ? 0.44 : playable ? 0.26 : wider ? 0.08 : 0.04;
    } else if (action === 'raise' && raiseLevel >= 2) {
      if ((paired && a >= 13) || (suited && a === 14 && b === 13)) return 1;
      const strong = (paired && a >= 11) || (a === 14 && (b === 13 || (suited && b === 12)));
      const wheelAce = suited && a === 14 && b <= 5;
      if (raiseLevel === 2) weight = strong ? 0.85 : premium ? 0.56 : wheelAce ? (late ? 0.27 : 0.16) : playable ? 0.12 : 0.018;
      else weight = strong ? 0.47 : wheelAce ? (late ? 0.14 : 0.08) : playable ? 0.055 : 0.008;
    } else if (premium) return 1;
    else if (action === 'raise') {
      if (late) weight = playable ? 0.67 : 0.11;
      else if (position === 'UTG') weight = playable ? 0.31 : 0.035;
      else weight = playable ? 0.42 : 0.05;
    }
    if (action === 'raise' && reraiseCallRatio > 1 && !premium) {
      const canDefend = (paired && a >= 7) || (suited && a >= 12 && b >= 10);
      const retention = canDefend ? 0.65 : playable ? 0.25 : 0.10;
      const pressure = Math.min(1, (reraiseCallRatio - 1) / 3);
      weight *= 1 - pressure * (1 - retention);
    }
    if (!profile) return weight;
    if (action === 'raise' && raiseLevel === 1 && profile.openPressure > 0) {
      const weak = Math.max(0, Math.min(1, (0.78 - preflopResponseStrength(cards)) / 0.34));
      weight *= 1 - 0.88 * profile.openPressure * weak;
    }
    const frequency = action === 'raise' ? profile.raises : profile.enters - profile.raises;
    // Scaling every combination by a constant disappears after normalization.
    // Change the range's shape, while shrinking observations toward a prior.
    const reference = action === 'raise' ? (late ? 0.26 : 0.16) : 0.14;
    const reliability = Math.min(0.85, Math.max(0, (profile.samples || 0) / ((profile.samples || 0) + 48)));
    const exponent = Math.max(0.45, Math.min(2.0, 1 - reliability * Math.log(Math.max(0.035, frequency) / reference)));
    return Math.max(0.002, Math.min(1, weight ** exponent));
  }
  function preflopResponseStrength(cards) {
    const [high, low] = cards.map(card => rankValue[card.value] || Number(card.value)).sort((a,b) => b-a);
    const suited = cards[0].suite === cards[1].suite;
    const gap = high === 14 && low <= 5 ? 5 - low : high - low - 1;
    let strength;
    if (high === low) strength = 0.43 + 0.042 * (high - 2);
    else {
      const connected = Math.max(0, 1 - Math.max(0, gap) / 3);
      strength = 0.10 + 0.029 * (high - 2) + 0.030 * (low - 2) +
        (suited ? 0.075 : 0) + 0.045 * connected +
        (high === 14 ? 0.055 : 0) + (low >= 10 ? 0.025 : 0);
      if (high === 14 && low <= 5 && suited) strength += 0.035;
    }
    return Math.round(Math.max(0.05, Math.min(0.98, strength)) * 25) / 25;
  }
  function persistPreflopSamples() {
    if (!roomId || !Number.isFinite(rangeHand) || !preflopSamples.size) return;
    const hand = roomId + '/' + rangeHand;
    const samples = [...preflopSamples];
    preflopSamples.clear();
    updateReads(preflopReadsKey, reads => {
      for (const [id, { action, name, limpResponse, opening }] of samples) {
        const openingCounts = {};
        for (const group of Object.keys(openingRatePriors)) {
          const observed = opening?.group === group;
          const size = observed ? opening.size : 0;
          openingCounts[group + 'OpenChances'] = Number(observed);
          openingCounts[group + 'Opens'] = Number(size > 0);
          openingCounts[group + 'OpenSizes'] = size;
        }
        addReadSample(reads, id, hand, {
          enters: Number(['raise', 'call', 'call_raise'].includes(action)), raises: Number(action === 'raise'),
          limpsFaced: Number(limpResponse !== undefined), limpsRaised: Number(limpResponse > 0),
          limpRaiseSizes: limpResponse ?? 0,
          ...openingCounts,
        }, name);
      }
    });
  }
  function openingGroup(gm, player) {
    const { dealerSeatPos, smallBlindSeatPos, bigBlindSeatPos } = gm.state;
    if (!dealerSeatPos || !smallBlindSeatPos || !bigBlindSeatPos) return undefined;
    if (dealerSeatPos !== smallBlindSeatPos) return 'multiway';
    if (player.posType === smallBlindSeatPos) return 'headsUpButton';
    if (player.posType === bigBlindSeatPos) return 'headsUpBlind';
    return undefined;
  }
  function headsUpBigBlindResponse(gm) {
    const { players, smallBlindSeatPos, bigBlindSeatPos, dealerSeatPos, gameSettings, tableData } = gm.state;
    const blind = gameSettings?.big_blind;
    if (!smallBlindSeatPos || dealerSeatPos !== smallBlindSeatPos || !(blind > 0)) return undefined;
    const live = players.filter(player => player.playState === 'playing');
    if (live.length !== 2) return undefined;
    const small = live.find(player => player.posType === smallBlindSeatPos && player.authUserId === gm.playerData?.id);
    const big = live.find(player => player.posType === bigBlindSeatPos);
    if (small?.thisStageActionDone !== 'call' || small.turnsMadeThisStage !== 1 ||
        small.totalStageBetsMade !== blind || big?.turnsMadeThisStage !== 1) return undefined;
    if (big.thisStageActionDone === 'check' && tableData?.totalRaisesDone === 0) return { player: big, size: 0 };
    if (big.thisStageActionDone === 'raise' && tableData?.totalRaisesDone === 1 && big.totalStageBetsMade > blind) {
      return { player: big, size: Math.min(10, (big.totalStageBetsMade - blind) / blind) };
    }
    return undefined;
  }
  function observeRaiseLevels(players, count, price) {
    if (!Number.isInteger(count) || count < 0) {
      preflopTurnSnapshot = undefined;
      return;
    }
    const previous = preflopTurnSnapshot;
    const turns = new Map(players.map(player => [player.id, player.turnsMadeThisStage]));
    if (previous && count < previous.count) {
      preflopRaiseLevels.clear();
      preflopRaiseAmounts.clear();
      preflopReraiseCalls.clear();
    }
    const acted = players.filter(player => Number.isInteger(player.turnsMadeThisStage) && player.turnsMadeThisStage > 0 &&
      player.turnsMadeThisStage !== previous?.turns.get(player.id));
    let allIn;
    const player = acted[0];
    if (acted.length === 1 && player.thisStageActionDone === 'all_in' && player.stack === 0 &&
        Number.isFinite(player.totalStageBetsMade) && previous?.price > 0 &&
        player.turnsMadeThisStage === previous.turns.get(player.id) + 1) {
      // The site labels both a shove and an all-in call "all_in". Only infer
      // the action when we observed the price before this player's turn.
      const increased = player.totalStageBetsMade > previous.price;
      if (count === previous.count || (increased && count === previous.count + 1)) {
        allIn = {id: player.id, action: increased ? 'raise' : 'call'};
      }
    }
    const changed = acted.filter(p => p.thisStageActionDone === 'raise' ||
      (p.id === allIn?.id && allIn?.action === 'raise'));
    for (const player of changed) preflopRaiseLevels.delete(player.id);
    if (changed.length === 1) {
      const [player] = changed;
      const isolated = previous && count === previous.count + 1 &&
        player.turnsMadeThisStage === previous.turns.get(player.id) + 1;
      if (isolated || (count === 1 && player.thisStageActionDone === 'raise')) preflopRaiseLevels.set(player.id, count);
    }
    preflopTurnSnapshot = { count, turns, price };
    return allIn;
  }
  function observeRanges(gm) {
    if (!gm?.state?.players) return;
    if (rangeHand !== gm.state.gameNumber) {
      persistPreflopSamples();
      rangeHand = gm.state.gameNumber;
      preflopActions.clear();
      preflopPositions.clear();
      preflopRaiseLevels.clear();
      preflopRaiseAmounts.clear();
      preflopReraiseCalls.clear();
      preflopTurnSnapshot = undefined;
    }
    if (!gm.stage?.isCurrentStage('pre_flop')) {
      persistPreflopSamples();
      return;
    }
    const raiseCount = gm.state.tableData?.totalRaisesDone;
    const maxStageBet = Math.max(0, ...gm.state.players.map(player => player.totalStageBetsMade || 0));
    const blind = gm.state.gameSettings?.big_blind;
    const allIn = observeRaiseLevels(gm.state.players, raiseCount, Math.max(blind || 0, maxStageBet));
    const raisedPrice = raiseCount > 0 && maxStageBet > blind;
    const limp = headsUpBigBlindResponse(gm);
    for (const player of gm.state.players) {
      const position = positionOf(gm, player);
      if (position) preflopPositions.set(player.id, position);
      const previous = preflopActions.get(player.id);
      const inferred = allIn && player.id === allIn.id ? allIn.action : undefined;
      const allInCall = inferred === 'call';
      const actionNow = inferred ?? player.thisStageActionDone;
      if (actionNow === 'raise') {
        preflopActions.set(player.id, 'raise');
        if (Number.isFinite(player.totalStageBetsMade) && player.totalStageBetsMade > 0) {
          preflopRaiseAmounts.set(player.id, player.totalStageBetsMade);
        }
      }
      if (actionNow === 'call' && previous === 'raise' && raisedPrice && raiseCount >= 2 &&
          (player.totalStageBetsMade === maxStageBet || allInCall)) {
        const ownRaise = preflopRaiseAmounts.get(player.id);
        if (ownRaise > 0 && maxStageBet > ownRaise) {
          preflopReraiseCalls.set(player.id, Math.max(preflopReraiseCalls.get(player.id) ?? 1, maxStageBet / ownRaise));
        }
      }
      if (actionNow === 'call' && previous !== 'raise') {
        const calledRaise = raisedPrice && (player.totalStageBetsMade === maxStageBet || allInCall);
        preflopActions.set(player.id, calledRaise || previous === 'call_raise' ? 'call_raise' : 'call');
      }
      const action = preflopActions.get(player.id) ?? player.thisStageActionDone;
      if (roomId && player.turnsMadeThisStage > 0 && validId(player.authUserId) && player.authUserId !== gm.playerData?.id &&
          ['raise', 'call', 'call_raise', 'check', 'fold'].includes(action)) {
        const sample = preflopSamples.get(player.authUserId);
        const limpResponse = limp?.player === player ? limp.size : sample?.limpResponse;
        let opening = sample?.opening;
        const group = openingGroup(gm, player);
        if (!opening && group && blind > 0 && player.turnsMadeThisStage === 1) {
          if (action === 'raise' && preflopRaiseLevels.get(player.id) === 1 && player.totalStageBetsMade > blind) {
            opening = { group, size: Math.min(12, player.totalStageBetsMade / blind) };
          } else if (raiseCount === 0 && ['call', 'check', 'fold'].includes(action)) {
            opening = { group, size: 0 };
          }
        }
        preflopSamples.set(player.authUserId, { action, name: player.name, limpResponse, opening });
      }
    }
  }
  class InvalidDealtCards extends Error {}
  function remainingDeck(gm, hole, board) {
    const suits = Object.keys(gm.cards.cardOrderSuits || {});
    const ranks = gm.cards.cardValues;
    const visible = [...hole, ...board];
    if (suits.length !== 4 || !Array.isArray(ranks) || new Set(ranks).size !== 13 || ranks.length !== 13 ||
        visible.some(card => !card || !suits.includes(card.suite) || !ranks.includes(card.value))) {
      throw new InvalidDealtCards('Unsupported visible cards or deck.');
    }
    const known = new Set(visible.map(card => card.suite + ':' + card.value));
    if (known.size !== visible.length) throw new InvalidDealtCards('Duplicate visible cards.');
    return suits.flatMap((suite, suitIndex) => ranks.map((value, rankIndex) => ({
      suite, value, cardID: suitIndex * ranks.length + rankIndex,
    }))).filter(card => !known.has(card.suite + ':' + card.value));
  }
  function loadReads(storageKey = readsKey) {
    try {
      const reads = JSON.parse(window.localStorage?.getItem(storageKey) || '{}');
      return reads && typeof reads === 'object' && !Array.isArray(reads) ? reads : {};
    } catch { return {}; }
  }
  function readKey(playerId, spot) {
    return validId(playerId) ? spot + ':' + playerId : undefined;
  }
  function updateReads(storageKey, modify) {
    const update = () => {
      try {
        const reads = loadReads(storageKey);
        modify(reads);
        const kept = Object.entries(reads).sort((a, b) => b[1].at - a[1].at).slice(0, 500);
        window.localStorage?.setItem(storageKey, JSON.stringify(Object.fromEntries(kept)));
      } catch { /* Browser storage is optional. */ }
    };
    const locks = window.navigator?.locks;
    if (locks) locks.request(storageKey, update).catch(() => {});
    else update();
  }
  function playerName(name) {
    return typeof name === 'string' ? name.trim().slice(0, 40) : '';
  }
  function addReadSample(reads, key, hand, counters, name) {
    const stored = Object.hasOwn(reads, key) ? reads[key] : undefined;
    if (stored?.recent?.includes(hand)) return;
    const decay = stored?.total >= 100 ? 0.99 : 1;
    const next = { total: (stored?.total || 0) * decay + 1, recent: [...(stored?.recent || []).slice(-15), hand], at: Date.now() };
    const displayName = playerName(name) || stored?.name;
    if (displayName) next.name = displayName;
    for (const [name, count] of Object.entries(counters)) next[name] = (stored?.[name] || 0) * decay + count;
    Object.defineProperty(reads, key, { value: next, enumerable: true, configurable: true, writable: true });
  }
  function preflopProfile(player, reads, group, raiseTo) {
    const read = validId(player.authUserId) && reads[player.authUserId];
    if (!(read?.total >= 24)) return undefined;
    const profile = { enters: (6 + read.enters) / (24 + read.total), raises: (3 + read.raises) / (24 + read.total),
      samples: Math.round(read.total), name: playerName(player.name) || playerName(read.name) };
    const chances = read[group + 'OpenChances'];
    if (!(group && chances >= 32 && raiseTo >= 5)) return profile;
    const opens = read[group + 'Opens'] ?? 0;
    const typical = (12 + (read[group + 'OpenSizes'] ?? 0)) / (4 + opens);
    const reference = openingRatePriors[group];
    const rate = (16 * reference + opens) / (16 + chances);
    const tightness = Math.max(0, Math.min(1, (reference - rate) / (0.70 * reference)));
    const absoluteSize = Math.min(1, (raiseTo - 4) / 4);
    const unusualSize = Math.max(0, Math.min(1, (raiseTo - Math.max(4, 1.30 * typical)) / 3));
    const sizePressure = 0.65 * absoluteSize + 0.35 * unusualSize;
    const openPressure = tightness * sizePressure;
    return openPressure > 0 ? { ...profile, openPressure, openRate: rate, openSamples: Math.round(chances) } : profile;
  }
  function limpResponseModel(opponent, reads) {
    const observed = validId(opponent.authUserId) ? reads[opponent.authUserId] : undefined;
    const samples = observed?.limpsFaced ?? 0;
    const raises = observed?.limpsRaised ?? 0;
    if (samples < 8) return { rate: 0.45, size: 2.5, samples: 0 };
    return { rate: (5.4 + raises) / (12 + samples), size: (10 + (observed.limpRaiseSizes ?? 0)) / (4 + raises), samples: Math.round(samples) };
  }
  function recordShowdown(playerId, spot, handKey, weak, size, fullBand, shortBand) {
    const key = readKey(playerId, spot);
    if (!key || !handKey) return;
    const keys = size ? [key, readKey(playerId, spot + ':' + size)] : [key];
    updateReads(readsKey, reads => {
      if (keys.some(name => reads[name]?.recent?.includes(handKey))) return;
      const previous = reads[keys[1]]?.fullRiver;
      const short = reads[keys[1]]?.shortRiver;
      for (const name of keys) addReadSample(reads, name, handKey, { weak: Number(weak) });
      if (spot === 'multiway' && size) {
        let bands = Array.isArray(previous) ? previous.slice(-32) : [];
        if (fullBand !== undefined) {
          bands.push(fullBand);
          if (bands.length > 32) bands.shift();
          if (bands.length > 5 && bands.slice(-5).filter(b => b === 2).length >= 4) bands = bands.slice(-5);
        }
        reads[keys[1]].fullRiver = bands;
        if (shortBand !== undefined || Array.isArray(short)) {
          const recent = Array.isArray(short) ? short.slice(-32) : [];
          if (shortBand !== undefined) recent.push(shortBand);
          reads[keys[1]].shortRiver = recent.slice(-32);
        }
      }
    });
  }
  function bluffModel(playerId, spot, size, fullLead = false) {
    const reads = loadReads();
    let bySize = size && reads[readKey(playerId, spot + ':' + size)];
    let leadValue;
    if (fullLead && bySize?.fullRiver !== undefined) {
      const bands = bySize.fullRiver;
      const valid = Array.isArray(bands) && bands.length <= 32 && bands.every(b => b === 0 || b === 1 || b === 2);
      const total = valid ? bands.length : 0;
      const weak = valid ? bands.filter(b => b === 0).length : 0;
      bySize = { total, weak };
      const recentStrong = valid ? bands.reduce((p, band) => band === 0 ? p : 0.8 * p + (band === 2 ? 0.2 : 0), 0.5) : 0;
      const recentMiddle = valid ? bands.reduce((p, band) => 0.8 * p + (band === 1 ? 0.2 : 0), 0) : 0;
      const repeatedWeak = total >= 2 && bands[total - 1] === 0 && bands[total - 2] === 0;
      leadValue = { total: total - weak, strong: valid ? bands.filter(b => b === 2).length : 0, recentStrong, recentMiddle, repeatedWeak, shown: total };
    }
    const sized = bySize?.total >= 12;
    // A tracked size needs its own sample before it can affect a call.
    const read = size ? (sized ? bySize : undefined) : reads[readKey(playerId, spot)];
    const total = read?.total || 0;
    const source = sized ? size : total >= 12 ? 'all sizes' : 'prior';
    // Raising over a river bet represents a different range from leading.
    // Keep the two showdown histories separate, even for the same bet size.
    const raised = spot.endsWith(' raise');
    const prior = raised ? 0.12 : 0.25;
    const uncertainty = raised ? 0.09 : 0.15;
    if (total < 12) return { center: prior, low: prior - uncertainty, high: prior + uncertainty,
      samples: 0, source, size, spot, leadValue };
    // A shown river bluff is an imperfect proxy. Start with a 24-hand prior
    // and cap how much a revealed-only sample can move the model.
    const center = Math.max(raised ? 0.06 : 0.12, Math.min(sized ? 0.65 : 0.42, (24 * prior + read.weak) / (24 + total)));
    const spread = Math.max(raised ? 0.06 : 0.09, uncertainty - total / 1800);
    return { center, low: Math.max(0.03, center - spread),
      high: Math.min(0.80, center + spread), samples: Math.round(total), source, size, spot, leadValue };
  }
  function singleContributionChange(current, previous, playerId) {
    const prior = previous?.get(playerId);
    if (!prior) return undefined;
    const samePlayers = current.size === previous.size && [...current].every(([id, entry]) => {
      const old = previous.get(id);
      if (!old) return false;
      if (id === playerId) return entry.turns === old.turns + 1 &&
        entry.total - old.total === entry.street - old.street;
      return entry.total === old.total && entry.street === old.street && entry.turns === old.turns;
    });
    if (!samePlayers) return undefined;
    const entries = [...previous.values()];
    const toCall = Math.max(...entries.map(entry => entry.street)) - prior.street;
    return { paid: current.get(playerId).street - prior.street, toCall,
      potAfterCalling: entries.reduce((sum, entry) => sum + entry.total, toCall) };
  }
  const raiseMemoryKey = 'patio-autoplay-raise-responses-v1';
  let raiseFrame;
  function raiseSpot(length, count, fraction) {
    return [length, count === 1 ? 'hu' : 'multi', fraction <= 0.5 ? 'small' : fraction <= 0.8 ? 'medium' : 'large'].join('/');
  }
  function observeRaiseResponses(gm) {
    const old = raiseFrame;
    raiseFrame = undefined;
    const table = roomId || gm.room?.isInRoomId, hero = gm.playerData?.id;
    const { players, gameNumber } = gm.state;
    const street = gm.stage?.getStageType?.(gm.stage.currentStageID);
    const length = {pre_flop: 0, flop: 3, turn: 4, river: 5}[street];
    if (!table || !validId(hero) || !Number.isInteger(gameNumber) || !Number.isInteger(length) ||
        !Array.isArray(players) || !players.some(p => p.authUserId === hero && p.playState === 'playing')) return;
    const current = new Map();
    for (const p of players) {
      if (!Number.isInteger(p.turnsMadeThisStage) || !Number.isFinite(p.totalBetsMade) ||
          !Number.isFinite(p.totalStageBetsMade) || current.has(p.id)) return;
      current.set(p.id, {total:p.totalBetsMade, street:p.totalStageBetsMade, turns:p.turnsMadeThisStage, user:p.authUserId});
    }
    const hand = table + '/' + gameNumber;
    raiseFrame = { hand, length, hero, current };
    if (old?.hand !== hand || old.length !== length || old.hero !== hero || current.size !== old.current.size ||
        players.some(p => old.current.get(p.id)?.user !== p.authUserId)) return;
    const actor = players.find(p => old.current.get(p.id)?.turns !== p.turnsMadeThisStage);
    if (!actor) {
      if (players.every(p => old.current.get(p.id)?.total === p.totalBetsMade &&
          old.current.get(p.id)?.street === p.totalStageBetsMade)) raiseFrame.spot = old.spot;
      return;
    }
    const change = singleContributionChange(current, old.current, actor.id);
    if (!change || !(change.toCall > 0 && change.potAfterCalling > 0)) return;
    const {paid, toCall, potAfterCalling} = change;
    const action = actor.thisStageActionDone;
    if (actor.authUserId === hero) {
      if (action === 'raise' && paid > toCall && (length || gm.state.tableData?.totalRaisesDone > 1)) {
        const count = players.filter(p => p.playState === 'playing').length - 1;
        raiseFrame.spot = raiseSpot(length, count, (paid - toCall) / potAfterCalling);
      }
      return;
    }
    if (!old.spot || !validId(actor.authUserId)) return;
    const response = action === 'fold' && paid === 0 ? 0 :
      ['call','all_in'].includes(action) && paid === toCall ? 1 :
      ['raise','all_in'].includes(action) && paid > toCall ? 2 : undefined;
    if (response === undefined) return;
    if (response !== 2) raiseFrame.spot = old.spot;
    const key = readKey(actor.authUserId, old.spot);
    updateReads(raiseMemoryKey, reads => {
      const prior = reads[key];
      const now = Date.now();
      const rows = recentResponses(prior, now);
      if (!rows.some(r => r[0] === hand)) reads[key] = {at:now, rows:[...rows.slice(-31), [hand,response,now]]};
    });
  }
  function recentResponses(entry, now) {
    return Array.isArray(entry?.rows) ? entry.rows.slice(-32).filter(r => Array.isArray(r) && typeof r[0] === 'string' &&
      [0,1,2].includes(r[1]) && Number.isFinite(r[2]) && now >= r[2] && now - r[2] <= 30 * 86400000) : [];
  }
  const responsePrior = [
    [359,169,471], [563,117,320], [431,188,380], [591,164,244],
    [416,209,375], [597,179,224], [371,251,378], [530,250,220]
  ];
  function predictResponse(rows, spot, now) {
    const [street, seats] = spot.split('/');
    const index = 2 * [0,3,4,5].indexOf(Number(street)) + Number(seats === 'multi');
    const counts = responsePrior[index];
    const mass = counts[0] + counts[1] + counts[2];
    const prior = counts.map(x => x / mass);
    const weights = prior.map(p => 5 * p);
    let total = 5, decay = 1;
    for (let i = rows.length - 1; i >= 0; i--) {
      const [,action,time] = rows[i];
      const weight = decay * Math.pow(0.5, (now - time) / 604800000);
      weights[action] += weight;
      total += weight;
      decay *= 0.9;
    }
    const probabilities = weights.map(w => w / total);
    return {prior, probabilities};
  }
  function responseTilt(reads, opponents, spot, profiles) {
    let tilt = 0, legacy = 0, samples = 0;
    const now = Date.now();
    const seen = new Set();
    for (const p of opponents) {
      if (!validId(p.authUserId)) continue;
      if (seen.has(p.authUserId)) return {tilt:0, legacy:0, samples:0};
      seen.add(p.authUserId);
      const rows = recentResponses(reads[readKey(p.authUserId, spot)], now);
      if (rows.length < 12 || new Set(rows.map(r => r[0])).size !== rows.length ||
          rows.some((r,i) => !r[0] || (i && r[2] < rows[i-1][2]))) continue;
      const {prior, probabilities:q} = predictResponse(rows, spot, now);
      let mass = 0, sum = 0;
      for (const [,action] of rows) {
        mass = mass * 0.9 + 1;
        sum = sum * 0.9 + (action === 0 || (action === 2 && profiles === 3) ? -1 : 1);
      }
      legacy += sum / (mass + 8);
      const shift = q[1] - prior[1] + (profiles === 3 ? -0.25 : 1.25) * (q[2] - prior[2]);
      tilt += Math.max(-0.5, Math.min(0.5, shift));
      samples += rows.length;
    }
    const n = Math.max(1, opponents.length);
    return {tilt:tilt / n, legacy:legacy / n, samples};
  }
  function raiseRatio(current, previous, playerId) {
    const player = current.get(playerId);
    if (!player || player.street <= 0) return undefined;
    const change = singleContributionChange(current, previous, playerId);
    if (change) {
      const increment = change.paid - change.toCall;
      if (increment <= 0) return 0;
      if (change.potAfterCalling > 0) return increment / change.potAfterCalling;
    }
    // A lone street contribution on the player's first action is an opening bet.
    if (player.turns === 1 && [...current].every(([id, entry]) => id === playerId || entry.street === 0)) {
      const priorPot = [...current.values()].reduce((sum, entry) => sum + entry.total - entry.street, 0);
      if (priorPot > 0) return player.street / priorPot;
    }
    return undefined;
  }
  function sizeClass(ratio) {
    return ratio === undefined ? undefined : ratio === 0 ? 'call' : ratio > 1 ? 'overbet' : 'standard';
  }
  function raiseCallKey(id, match) {
    const role = match.bet ? 'bet-call' : 'flat-call';
    return readKey(id, 'river raise ' + role + (match.price <= 0.20 ? ' small' : ' large'));
  }
  const callBand = share => share < 0.5 ? 0 : share < 0.85 ? 1 : 2;
  function raiseValueKey(id, size) {
    return readKey(id, 'multiway raise value ' + size);
  }
  function callerAdjustment(read, caller, table, bluffRead) {
    if (!(read?.total >= 12 && Number.isFinite(read.total))) return;
    const counts = [read.low, read.middle, read.high];
    if (!counts.every(n => Number.isFinite(n) && n >= 0) ||
        Math.abs(counts[0] + counts[1] + counts[2] - read.total) > 1e-6) return;
    // Calibrate on the public board before removing our own blockers.
    const mass = [0, 0, 0];
    for (const share of table) {
      if (!Number.isFinite(share)) continue;
      mass[callBand(share)] += callerWeight(caller, share);
    }
    const total = mass[0] + mass[1] + mass[2];
    if (!total) return;
    // Shrink shown hands toward the existing price model. Mucked hands
    // are missing from this sample, so bound the change in either direction.
    // A loose caller alone cannot justify catching a bluff.
    if (!bluffRead && (counts[0] / read.total > mass[0] / total ||
        counts[2] / read.total < mass[2] / total)) return;
    return mass.map((m, i) => m > 0 ? Math.max(0.5, Math.min(1.75,
      (24 + counts[i] * total / m) / (24 + read.total))) : 1);
  }
  function riverDefenseKey(id, price) {
    return readKey(id, price <= 0.20 ? 'multiway river small' : 'multiway river large');
  }
  // Estimate how selective a caller is using only prior hands at a similar
  // price. An opponent's willingness to continue is not a bluff read.
  function riverDefenseShift(reads, id, price) {
    if (!validId(id)) return 0;
    const read = reads?.[riverDefenseKey(id, price)];
    if (!(read?.total >= 8 && read.continued >= 0 && read.continued <= read.total)) return 0;
    const prior = price <= 0.20 ? 0.55 : 0.35;
    const difference = (read.continued - prior * read.total) / (20 + read.total);
    return Math.max(-0.10, Math.min(0.10, -0.45 * difference));
  }
  function observeRiverDefense(gm, players, current, previous, live) {
    if (!previous || live < 2) return;
    const raises = gm.state.tableData?.totalRaisesDone;
    const priorRaise = [...streetBets[2].values()].some(b => b.lastBet?.raiseLevel >= 2);
    for (const p of players) {
      const id = p.authUserId;
      if (!validId(id) || id === gm.playerData?.id) continue;
      const action = p.thisStageActionDone;
      const folded = action === 'fold';
      if (live + Number(folded) < 3 || (!folded && (p.playState !== 'playing' ||
          !['call', 'raise', 'all_in'].includes(action)))) continue;
      const change = singleContributionChange(current, previous, p.id);
      if (!(change?.toCall > 0 && change.potAfterCalling > change.toCall)) continue;
      // Retain a later call without logging a second opening response.
      const invested = previous.get(p.id).street;
      if ((priorRaise || raises >= 2 || invested > 0) && change.paid === change.toCall && ['call', 'all_in'].includes(action)) {
        const bet = Boolean(streetBets[2].get(id)?.lastBet);
        riverMatches.set(id, { price: change.paid / change.potAfterCalling, bet, turns: p.turnsMadeThisStage });
      }
      if (riverDefenses.has(id) || priorRaise) continue;
      // Only first responses to an opening bet. A short all-in cannot
      // contest the full pot and has a different price.
      if (previous.get(p.id).street !== 0 || (folded ? change.paid !== 0 : change.paid < change.toCall)) continue;
      // The client counts "raise" but can send a separate "all_in" action.
      const first = raises === 1 + Number(change.paid > change.toCall);
      const shove = action === 'all_in' && change.paid > change.toCall && raises === 1;
      const facingShove = raises === 0 && players.some(q => q !== p && q.thisStageActionDone === 'all_in' &&
        previous.get(q.id)?.street === change.toCall);
      if (!first && !shove && !facingShove) continue;
      const price = change.toCall / change.potAfterCalling;
      const comparable = gm.state.players.length === 9 && gm.state.gameSettings?.big_blind === 20000 &&
        !gm.state.tournamentId && live + Number(folded) >= 4 && price >= 0.25 && price <= 1 / 3 &&
        [...previous.values()].filter(entry => entry.street > 0).length === 1;
      riverDefenses.set(id, { price, continued: !folded, called: change.paid === change.toCall, comparable });
      if (raises === 1 && action === 'call' && change.paid === change.toCall && live >= 4 && live <= 5 &&
          gm.state.players.length === 9 && gm.state.gameSettings?.big_blind === 20000 && !gm.state.tournamentId &&
          [...previous.values()].filter(entry => entry.street > 0).length === 1) {
        const bettor = players.find(q => q.thisStageActionDone === 'raise' && q.totalStageBetsMade === change.toCall);
        const lead = bettor && currentPostflopBet(bettor, 2);
        if (pricedRiverLead(lead) && lead.fieldSize === live && lead.size) {
          firstRiverCalls.set(id, { key: readKey(id, 'Macau first call ' + lead.size), turns: p.turnsMadeThisStage,
            position: p.posType, paid: p.totalBetsMade });
        }
      }
    }
  }
  function persistStreetSamples() {
    if (!streetSamples.size && !riverDefenses.size) return;
    const defenses = [...riverDefenses];
    riverDefenses.clear();
    const samples = [...streetSamples];
    streetSamples.clear();
    // Unidentified tables can still use actions within this hand, but do not
    // merge them into long-term opponent statistics.
    if (!observedTable) return;
    const hand = observedHand;
    const street = contributionStreet;
    updateReads(postflopReadsKey, reads => {
      for (const [id, response] of defenses) {
        const key = riverDefenseKey(id, response.price);
        const previous = reads[key];
        if (!key || previous?.recent?.includes(hand)) continue;
        addReadSample(reads, key, hand, { continued: Number(response.continued) });
        const recent = Array.isArray(previous?.decisions) ? previous.decisions.slice(-7) : [];
        reads[key].decisions = [...recent, Number(response.continued)];
        const calls = Array.isArray(previous?.macauCalls) ? previous.macauCalls.slice(-24) : [];
        if (response.comparable) calls.push(Number(response.called));
        if (calls.length) reads[key].macauCalls = calls.slice(-24);
      }
      for (const [id, sample] of samples) {
        const counters = street === 'river'
          ? { opportunities: 1, leads: Number(sample.ratio > 0),
            overbets: Number(sample.ratio > 1), overbetSizes: sample.ratio > 1 ? Math.min(5, sample.ratio) : 0 }
          : { aggressive: Number(sample.aggressive) };
        if (street !== 'river') {
          for (const band of ['cheap', 'large']) {
            for (const type of ['fold', 'call', 'raise']) {
              counters[band + type] = Number(sample.response === band + type);
            }
          }
        }
        addReadSample(reads, readKey(id, street), hand, counters, sample.name);
      }
    });
  }
  function riverPressureRead(opponent) {
    const read = loadReads(postflopReadsKey)[readKey(opponent.authUserId, 'river')];
    if (!(read?.total >= 12) || !(read.overbets >= 3) || !Number.isFinite(read.overbetSizes)) return undefined;
    const rate = (1 + read.overbets) / (12 + read.total);
    if (rate < 0.18) return undefined;
    return { rate: Math.min(0.55, rate), potRatio: read.overbetSizes / read.overbets, samples: Math.round(read.total) };
  }
  // Recover a missed raise when only the hero and raiser invested.
  // A short all-in call cannot create a new high bet. A third investor
  // makes reconstruction ambiguous even if that player has since folded.
  function missedRiverRaise(gm, player, inHand) {
    if (inHand.length < 2) return;
    const hero = inHand.find(p => p.authUserId === gm.playerData?.id);
    if (!hero || hero === player || !(hero.totalStageBetsMade > 0)) return;
    const raises = gm.state.tableData?.totalRaisesDone;
    const shove = player.thisStageActionDone === 'all_in' && hero.stack > 0 && hero.thisStageActionDone === 'raise';
    if (!(raises >= 2 || (raises === 1 && shove))) return;
    const extra = player.totalStageBetsMade - hero.totalStageBetsMade;
    if (!(extra > 0) || gm.state.players.some(p => p !== hero && p !== player && p.totalStageBetsMade !== 0)) return;
    const matched = gm.state.players.reduce((sum, p) => sum + p.totalBetsMade, 0) - extra;
    if (matched > 0) return extra / matched;
  }
  function pricedRiverLead(bet) {
    return bet?.spot === 'multiway' && bet.ratio >= (bet.fieldSize === 9 ? 0.5 : 0.75);
  }
  function observePostflop(gm) {
    const players = gm?.state?.players;
    if (!Array.isArray(players) || !Number.isFinite(gm.state.gameNumber)) return;
    const table = roomId || gm.room?.isInRoomId || undefined;
    const street = gm.stage?.getStageType?.(gm.stage.currentStageID);
    const number = gm.state.gameNumber;
    // The live client increments its displayed hand counter when showdown starts.
    const showdownOfPrevious = table === observedTable && street === 'showdown' && number === observedGameNumber + 1;
    const currentHand = showdownOfPrevious ? observedHand : (table || '') + '/' + number;
    if (observedHand !== currentHand) {
      persistStreetSamples();
      observedTable = table;
      observedHand = currentHand;
      observedGameNumber = number;
      riverMatches.clear();
      firstRiverCalls.clear();
      for (const bets of streetBets) bets.clear();
      for (const calls of streetCalls) calls.clear();
      contributions = undefined;
      contributionStreet = undefined;
    }
    const index = postflopStreets.indexOf(street);
    if (contributionStreet && street && contributionStreet !== street) {
      persistStreetSamples();
      contributionStreet = undefined;
      contributions = undefined;
    }
    if (index >= 0) {
      const inHand = players.filter(player => player.playState === 'playing');
      const bets = streetBets[index];
      const calls = streetCalls[index];
      const current = new Map(players.filter(player => Number.isFinite(player.totalBetsMade) &&
        Number.isFinite(player.totalStageBetsMade) && Number.isInteger(player.turnsMadeThisStage)).map(player => [player.id, {
        total: player.totalBetsMade, street: player.totalStageBetsMade, turns: player.turnsMadeThisStage,
      }]));
      const previous = contributionStreet === street && current.size === players.length ? contributions : undefined;
      if (index === 2) observeRiverDefense(gm, players, current, previous, inHand.length);
      if (index === 2 && gm.state.tableData?.totalRaisesDone > 1) firstRiverCalls.clear();
      const unopenedHeadsUpRiver = street === 'river' && inHand.length === 2 &&
        inHand.some(player => player.authUserId === gm.playerData?.id) && previous &&
        [...previous.values()].every(entry => entry.street === 0);
      for (const player of inHand) {
        const id = player.authUserId;
        if (inHand.length < 2 || id === gm.playerData?.id || !validId(id)) continue;
        const action = player.thisStageActionDone;
        if (unopenedHeadsUpRiver && player.turnsMadeThisStage === 1 && !streetSamples.has(id)) {
          const change = singleContributionChange(current, previous, player.id);
          if (change && change.potAfterCalling > 0 &&
              ((action === 'check' && change.paid === 0) || (['raise', 'all_in'].includes(action) && change.paid > 0))) {
            streetSamples.set(id, { ratio: change.paid / change.potAfterCalling, name: player.name });
          }
        }
        if (calls && ['call', 'all_in'].includes(action)) {
          const change = singleContributionChange(current, previous, player.id);
          // An incomplete all-in may contest a different pot and has a different price.
          if (change?.toCall > 0 && change.paid === change.toCall && change.potAfterCalling > change.paid) {
            const price = change.paid / change.potAfterCalling;
            calls.set(id, Math.max(calls.get(id) ?? 0, price));
          }
        }
        if (!['raise', 'all_in'].includes(action)) continue;
        const seen = bets.get(id);
        if (seen && seen.turns === player.turnsMadeThisStage) continue;
        const measured = current.size === players.length ? raiseRatio(current, previous, player.id) : undefined;
        const recovered = street === 'river' && measured === undefined ? missedRiverRaise(gm, player, inHand) : undefined;
        const ratio = measured ?? recovered;
        const aggression = ratio > 0 || (ratio === undefined && action === 'raise');
        const change = ratio > 0 ? singleContributionChange(current, previous, player.id) : undefined;
        const raises = gm.state.tableData?.totalRaisesDone;
        const raiseLevel = (change?.toCall > 0 || recovered > 0) ? Math.max(2, Number.isInteger(raises) ? raises : 2) : undefined;
        const field = inHand.length === 2 ? 'heads-up' : 'multiway';
        const spot = street === 'river' && raiseLevel >= 2 ? field + ' raise' : field;
        const halfPot = street === 'river' && spot === 'multiway' && inHand.length === 9 && ratio >= 0.5 && ratio < 0.75;
        const lastBet = aggression
          ? { spot, size: halfPot ? 'half-pot' : sizeClass(ratio), ratio, raiseLevel, fieldSize: inHand.length }
          : seen?.lastBet;
        bets.set(id, { turns: player.turnsMadeThisStage, aggression, classified: aggression || ratio === 0, lastBet });
      }
      if (index < 2) {
        for (const player of players) {
          const id = player.authUserId;
          if (!validId(id) || id === gm.playerData?.id || !(player.turnsMadeThisStage > 0)) continue;
          const observed = bets.get(id);
          const action = player.thisStageActionDone;
          const aggressive = Boolean(observed?.lastBet);
          const known = ['check', 'call', 'fold'].includes(action) ||
            (observed?.turns === player.turnsMadeThisStage && observed.classified);
          if (!known) continue;
          // Count the first unambiguous response to an opening bet once per street.
          // Keep it if the player acts again or the same snapshot is observed twice.
          let response = streetSamples.get(id)?.response;
          if (!response && gm.state.tableData?.totalRaisesDone === 1 + Number(aggressive) && action !== 'check') {
            const change = singleContributionChange(current, previous, player.id);
            if (change?.toCall > 0 && change.potAfterCalling > change.toCall &&
                previous.get(player.id).street === 0) {
              const type = action === 'fold' && change.paid === 0 ? 'fold' :
                change.paid === change.toCall ? 'call' : change.paid > change.toCall ? 'raise' : undefined;
              if (type) response = (change.toCall / change.potAfterCalling <= 0.2 ? 'cheap' : 'large') + type;
            }
          }
          streetSamples.set(id, { aggressive, name: player.name, response });
        }
      }
      contributions = current.size === players.length ? current : undefined;
      contributionStreet = street;
      return;
    }
    const riverBets = streetBets[2];
    if (!table || street !== 'showdown' || (!riverBets.size && !riverMatches.size) || !gm.handsEvaluator ||
        typeof gm.cards?.getCardsByUniqueIDs !== 'function') return;
    const board = gm.cards.getCardsByUniqueIDs(gm.data?.cardStacks?.community_stack?.cards || [], true);
    if (board.length !== 5) return;
    for (const player of players) {
      const observed = riverBets.get(player.authUserId)?.lastBet;
      const first = firstRiverCalls.get(player.authUserId);
      const match = riverMatches.get(player.authUserId) || (first && first.position === player.posType &&
        first.paid === player.totalBetsMade ? first : undefined);
      // The client clears street actions and turn counts on entering showdown.
      const shownCall = match && !match.done && player.playState !== 'folded' &&
        ((player.turnsMadeThisStage === 0 && !player.thisStageActionDone) ||
         (match.turns === player.turnsMadeThisStage && ['call', 'all_in'].includes(player.thisStageActionDone)));
      if ((!shownCall && (!observed || observed.done)) || !validId(player.posType)) continue;
      const faceUp = [...document.querySelectorAll('.player[data-pos-type="' + player.posType +
        '"] .hand .card[data-face-up="true"][data-card-unique-id]')].filter(visibleControl);
      const ids = [...new Set(faceUp.map(card => card.dataset.cardUniqueId))];
      if (ids.length !== 2) continue;
      const hole = gm.cards.getCardsByUniqueIDs(ids, true);
      if (hole.length !== 2) continue;
      const deck = remainingDeck(gm, hole, board);
      const strength = riverEquity(gm.handsEvaluator, hole, board, deck);
      if (observed && !observed.done) {
        observed.done = true;
        if (strength.minShare !== strength.maxShare) {
          const lead = observed.fieldSize >= 4 && pricedRiverLead(observed);
          const weak = strength.value <= 1 / 3;
          const band = lead ? (weak ? 0 : strength.value >= 0.85 ? 2 : 1) : undefined;
          recordShowdown(player.authUserId, observed.spot, currentHand, weak, observed.size,
            observed.fieldSize >= 7 ? band : undefined, observed.fieldSize <= 5 ? band : undefined);
          if ((lead || observed.spot === 'multiway raise') && observed.size && strength.value > 1 / 3) {
            const key = lead ? readKey(player.authUserId, 'river lead value ' + observed.size) :
              raiseValueKey(player.authUserId, observed.size);
            updateReads(postflopReadsKey, reads => addReadSample(reads, key, currentHand, {
              strong: Number(strength.value >= 0.85),
            }));
          }
        }
      }
      if (shownCall) {
        match.done = true;
        if (strength.minShare === strength.maxShare) continue;
        if (match === first) {
          updateReads(postflopReadsKey, reads => {
            const previous = reads[first.key];
            if (previous?.recent?.includes(currentHand)) return;
            const shown = Array.isArray(previous?.shown) ? previous.shown.slice(-15) : [];
            addReadSample(reads, first.key, currentHand, {});
            reads[first.key].shown = [...shown, Number(strength.value >= 0.80)];
          });
          continue;
        }
        const key = raiseCallKey(player.authUserId, match);
        const band = callBand(strength.value);
        updateReads(postflopReadsKey, reads => addReadSample(reads, key, currentHand, {
          low: Number(band === 0), middle: Number(band === 1), high: Number(band === 2),
        }));
      }
    }
  }
  // Exact showdown equity for each potential opponent holding against a
  // random legal holding from their own perspective (board-only blockers).
  // Equal ranks contribute half a win. Each holding blocks both of its cards.
  function riverOpponentEquities(evaluator, board, deck, deadline = Infinity) {
    if (board.length !== 5 || deck.length !== 47) return undefined;
    const holdings = [];
    for (let i = 0; i < deck.length - 1; i++) {
      if (performance.now() >= deadline) return undefined;
      for (let j = i + 1; j < deck.length; j++) {
        const a = deck[i], b = deck[j];
        holdings.push({ a: a.cardID, b: b.cardID, hand: evaluator.evaluatePlayerHand([a, b], board) });
      }
    }
    holdings.sort((a,b) => compare(a.hand,b.hand,evaluator));
    const result = new Float64Array(52 * 52).fill(NaN);
    const lowerByCard = new Uint16Array(52);
    const denominator = (deck.length - 2) * (deck.length - 3) / 2;
    for (let lo = 0; lo < holdings.length;) {
      if (performance.now() >= deadline) return undefined;
      let hi = lo + 1;
      while (hi < holdings.length && compare(holdings[lo].hand,holdings[hi].hand,evaluator) === 0) hi++;
      const equalByCard = new Uint16Array(52);
      for (let i = lo; i < hi; i++) { equalByCard[holdings[i].a]++; equalByCard[holdings[i].b]++; }
      for (let i = lo; i < hi; i++) {
        const {a,b} = holdings[i];
        const wins = lo - lowerByCard[a] - lowerByCard[b];
        const ties = hi - lo - equalByCard[a] - equalByCard[b] + 1;
        const equity = (wins + 0.5 * ties) / denominator;
        result[a*52+b] = result[b*52+a] = equity;
      }
      for (let i = lo; i < hi; i++) { lowerByCard[holdings[i].a]++; lowerByCard[holdings[i].b]++; }
      lo = hi;
    }
    return result;
  }
  function riverEquity(evaluator, hole, board, deck, { action, facingBet = false, position, model, profile,
    priorWeight, raiseLevel, reraiseCallRatio, responseEquities } = {}) {
    const own = evaluator.evaluatePlayerHand(hole, board);
    const combinations = [];
    let totalWeight = 0;
    let totalShare = 0;
    let minShare = 1;
    let maxShare = 0;
    for (let first = 0; first < deck.length - 1; first++) {
      for (let second = first + 1; second < deck.length; second++) {
        const cards = [deck[first], deck[second]];
        const hand = evaluator.evaluatePlayerHand(cards, board);
        const outcome = compare(own, hand, evaluator);
        const share = outcome > 0 ? 1 : outcome === 0 ? 0.5 : 0;
        minShare = Math.min(minShare, share);
        maxShare = Math.max(maxShare, share);
        const weight = startingWeight(cards, action, position, profile, raiseLevel, reraiseCallRatio) * (priorWeight?.(cards) ?? 1);
        totalWeight += weight;
        totalShare += weight * share;
        combinations.push({ hand, share, weight, responseStrength: responseEquities?.[cards[0].cardID * 52 + cards[1].cardID] });
      }
    }
    const result = {
      value: totalShare / totalWeight, error: 0,
      combinations: combinations.length, minShare, maxShare,
    };
    combinations.sort((a, b) => compare(a.hand, b.hand, evaluator));
    // Use the strongest and weakest thirds of the weighted prior as candidate
    // value bets and bluffs. Split equal-ranked hands proportionally at the cutoff.
    const third = totalWeight / 3;
    let lower = 0;
    let bluffShare = 0;
    let valueShare = 0;
    const groups = [];
    for (let first = 0; first < combinations.length;) {
      const hand = combinations[first].hand;
      let groupWeight = 0;
      let groupShare = 0;
      let groupResponse = 0;
      do {
        const item = combinations[first++];
        groupWeight += item.weight;
        groupShare += item.weight * item.share;
        groupResponse += item.weight * item.responseStrength;
      } while (first < combinations.length && compare(hand, combinations[first].hand, evaluator) === 0);
      const upper = lower + groupWeight;
      const share = groupShare / groupWeight;
      const bluffWeight = Math.max(0, Math.min(upper, third) - lower) / third;
      const valueWeight = Math.max(0, upper - Math.max(lower, 2 * third)) / third;
      bluffShare += share * bluffWeight;
      valueShare += share * valueWeight;
      groups.push({
        share, bluffWeight, valueWeight, weight: groupWeight / totalWeight,
        strength: (lower + upper) / (2 * totalWeight),
        responseStrength: Number.isFinite(groupResponse) ? groupResponse / groupWeight : undefined,
      });
      lower = upper;
    }
    result.groups = groups;
    result.blockerResponse = Boolean(responseEquities);
    result.facingBet = facingBet;
    if (!facingBet) return result;
    const bluffEquity = bluffShare;
    const valueEquity = valueShare;
    const mix = bluffRate => Math.min(maxShare, Math.max(minShare,
      valueEquity + bluffRate * (bluffEquity - valueEquity)));
    const rates = model || bluffModel(undefined, 'heads-up');
    return { ...result, value: mix(rates.center), valueEquity, bluffEquity,
      tight: mix(rates.low), loose: mix(rates.high), bluffRates: rates };
  }
  function betLikelihood(hole, board, evaluator) {
    const hand = evaluator.evaluatePlayerHand(hole, board);
    const value = card => rankValue[card.value] || Number(card.value);
    const ranks = hole.map(value).sort((a,b) => b-a);
    const shared = board.map(value).sort((a,b) => b-a);
    const distinct = [...new Set(shared)];
    const matches = ranks.filter(rank => shared.includes(rank));
    const pocket = ranks[0] === ranks[1];
    const kicker = ranks.find(rank => !shared.includes(rank)) || ranks[0];
    let made = 0.12 + 0.10 * (ranks[0] - 2) / 12;
    switch (hand.winType) {
      case 'straight_flush': made = 0.995; break;
      case 'four_of_a_kind': made = 0.985; break;
      case 'full_house': made = 0.965; break;
      case 'flush': made = 0.91 + 0.06 * (ranks[0] - 2) / 12; break;
      case 'straight': made = 0.91; break;
      case 'three_of_a_kind':
        made = matches.length || pocket ? 0.89 : 0.48 + 0.15 * (kicker - 2) / 12;
        break;
      case 'two_pair':
        made = matches.length === 2 && !pocket ? 0.84 :
          matches.length || pocket ? 0.65 + 0.12 * ((matches[0] || ranks[0]) / 14) : 0.36 + 0.18 * kicker / 14;
        break;
      case 'one_pair': {
        const paired = pocket ? ranks[0] : matches[0];
        if (paired !== undefined) {
          const better = distinct.filter(rank => rank > paired).length;
          made = better === 0 ? 0.73 + 0.07 * kicker / 14 : better === 1 ? 0.56 + 0.08 * kicker / 14 : 0.40 + 0.06 * kicker / 14;
        } else made = 0.20 + 0.12 * kicker / 14;
        break;
      }
    }
    if (board.length === 5) return Math.round(made * 50) / 50;
    const cards = [...hole, ...board];
    const flushDraw = hole.some(card => cards.filter(other => other.suite === card.suite).length === 4);
    const all = new Set(cards.flatMap(card => card.value === 'A' ? [1,14] : [value(card)]));
    const boardRanks = new Set(board.flatMap(card => card.value === 'A' ? [1,14] : [value(card)]));
    const outs = new Set();
    for (let first = 1; first <= 10; first++) {
      const window = [first,first+1,first+2,first+3,first+4];
      const missing = window.filter(rank => !all.has(rank));
      if (missing.length === 1 && window.some(rank => all.has(rank) && !boardRanks.has(rank)))
        outs.add(missing[0] === 1 ? 14 : missing[0]);
    }
    const open = outs.size >= 2;
    const overcards = ranks.filter(rank => rank > shared[0]).length;
    const draw = flushDraw && open ? 0.76 : flushDraw ? 0.59 : open ? 0.54 : outs.size ? 0.38 : 0;
    const adjusted = Math.max(made, draw + (draw > 0 ? 0.025 * overcards : 0));
    return Math.round(Math.min(0.995, adjusted + (made >= 0.4 && made < 0.83 ? draw * 0.07 : 0)) * 50) / 50;
  }
  function currentPostflopBet(player, street) {
    if (!['raise', 'all_in'].includes(player.thisStageActionDone)) return undefined;
    const observed = streetBets[street]?.get(player.authUserId);
    if (observed && observed.turns === player.turnsMadeThisStage) {
      return observed.aggression ? observed.lastBet : undefined;
    }
    return player.thisStageActionDone === 'raise' ? {} : undefined;
  }
  function postflopStyle(player, street, reads) {
    const read = reads[readKey(player.authUserId, street)];
    if (!(read?.total >= 24)) return undefined;
    const rate = (8 + read.aggressive) / (24 + read.total);
    const style = rate >= 0.45 ? 'frequent bettor' : rate <= 0.24 ? 'infrequent bettor' : 'mixed aggression';
    return { street, rate, style, samples: Math.round(read.total), name: playerName(player.name) || playerName(read.name) };
  }
  function lateCallPressure(gm, hero, opponents, board, call) {
    if (!(call > 0 && hero?.stack >= call) || (board.length !== 4 && board.length !== 5)) return undefined;
    // The price is additional chips. Do not count another player's uncalled
    // overage as money the hero could win.
    const cap = hero.totalBetsMade + call;
    const pot = gm.state.players.reduce((sum, p) => sum + Math.min(cap, p.totalBetsMade), 0);
    const ratio = call / Math.max(1, pot - call);
    const raised = gm.state.tableData?.totalRaisesDone >= 2 || (board.length === 5 &&
      opponents.some(p => currentPostflopBet(p, 2)?.raiseLevel >= 2));
    if (!(ratio >= 0.75 || (ratio >= 1 / 3 && call >= hero.stack / 3) ||
        (raised && ratio >= 0.5))) return undefined;
    const top = Math.max(...opponents.map(p => p.totalStageBetsMade));
    const leaders = opponents.filter(p => p.totalStageBetsMade === top && top > hero.totalStageBetsMade);
    return { ratio, raised, leader: leaders.length === 1 ? leaders[0] : undefined };
  }
  function postflopRanges(board, opponents, evaluator, call, pressure) {
    const street = board.length - 3;
    const earlier = opponents.map(player => streetBets.slice(0, Math.max(0, street)).map((bets, index) => {
      const bet = bets.get(player.authUserId)?.lastBet;
      const callPrice = streetCalls[index]?.get(player.authUserId);
      return bet || callPrice !== undefined ? { bet, callPrice } : undefined;
    }));
    const current = opponents.map(player => call > 0 && street >= 0 ? currentPostflopBet(player, street) : undefined);
    // A reload or missed snapshot can hide the latest raise. Only infer
    // aggression from a unique outstanding wager, never from a short caller.
    if (street === 1 && pressure?.leader) {
      const i = opponents.indexOf(pressure.leader);
      const prior = current[i];
      const field = opponents.length === 1 ? 'heads-up' : 'multiway';
      const raiseLevel = prior?.raiseLevel ?? (pressure.raised ? 2 : undefined);
      const spot = prior?.spot ?? field;
      current[i] = { ...prior, raiseLevel, spot };
    }
    const stored = street >= 0 ? loadReads(postflopReadsKey) : {};
    const styles = opponents.map(player => postflopStreets.slice(0, 2).map(name => postflopStyle(player, name, stored)));
    const relevantStyle = styles.find((line, index) => current[index] && line[street]?.name)?.[street] ??
      styles.find(line => line[street]?.name)?.[street] ??
      styles.find((line, index) => earlier[index][street - 1]?.bet && line[street - 1]?.name)?.[street - 1];
    const boards = [board.slice(0, 3), board.slice(0, 4), board];
    const cache = boards.map(() => new Map());
    function likelihoodOnBoard(hole, index) {
      const key = hole.map(card => card.cardID).sort((a, b) => a - b).join('/');
      const weights = cache[index];
      if (!weights.has(key)) weights.set(key, betLikelihood(hole, boards[index], evaluator));
      return weights.get(key);
    }
    function weight(hole, index, bet, style) {
      const likelihood = likelihoodOnBoard(hole, index);
      if (index === 2) return likelihood;
      const sizing = Number.isFinite(bet.ratio) ? 0.75 + 0.35 * bet.ratio + (bet.spot === 'multiway' ? 0.15 : 0) : 1;
      const tendency = style ? Math.max(-0.22, Math.min(0.18, (1 / 3 - style.rate) * 0.65)) : 0;
      const power = Math.max(0.72, Math.min(1.65, sizing + tendency));
      if (!(bet.raiseLevel >= 2)) return likelihood ** power;
      const threshold = 0.74 + 0.06 * Math.min(2, bet.raiseLevel - 2) + tendency + (bet.spot === 'multiway' ? 0.04 : 0);
      const raiseLikelihood = 0.12 + 0.88 * continueProbability(likelihood, threshold);
      return likelihood ** power * raiseLikelihood;
    }
    function priorWeight(hole, index) {
      return earlier[index].reduce((product, action, previous) => {
        if (!action) return product;
        // Use one signal per street to avoid counting a raise and call twice.
        if (action.bet) {
          const floor = action.bet.raiseLevel >= 2 ? 0.35 : 0.55;
          return product * (floor + (1 - floor) * weight(hole, previous, action.bet, styles[index][previous]));
        }
        const penalty = Math.min(0.55, 1.5 * action.callPrice);
        return product * (1 - penalty * (1 - likelihoodOnBoard(hole, previous)));
      }, 1);
    }
    const historyStreets = Math.max(0, ...earlier.map(line => line.filter(Boolean).length));
    const pricedCalls = earlier.some(line => line.some(action => action && !action.bet));
    const observedPostflopReraise = current.some(bet => bet?.raiseLevel >= 2) ||
      earlier.some(line => line.some(action => action?.bet?.raiseLevel >= 2));
    return { current, historyStreets, pricedCalls, observedPostflopReraise, priorWeight, relevantStyle,
      boardLikelihood: hole => likelihoodOnBoard(hole, street),
      frequentTurnBettor: Boolean(street === 1 && pressure?.leader &&
        styles[opponents.indexOf(pressure.leader)]?.[street]?.style === 'frequent bettor'),
      stressTurn: Boolean(pressure && street === 1 && opponents.length === 1),
      currentWeight: (hole, index, ordinary = false) => {
        const bet = current[index];
        if (!bet) return 1;
        const base = weight(hole, street, bet, styles[index][street]);
        if (ordinary || !pressure || (pressure.leader && pressure.leader !== opponents[index])) return base;
        // For expensive calls, weight strong holdings more heavily while
        // retaining draws and bluffs. Turn raises already have a separate prior.
        if (street !== 1 || bet.raiseLevel >= 2) return base;
        const strong = continueProbability(likelihoodOnBoard(hole, street), pressure.raised ? 0.79 : 0.72);
        const discount = styles[index][street]?.style === 'frequent bettor' ? 0.35 : 0.65;
        return base * (1 - discount * (1 - strong));
      } };
  }
  function tableRake(gm) {
    if (gm.state.tournamentId) return undefined;
    const percent = Number(gm.state.settings?.rake_percent);
    if (!Number.isFinite(percent) || !(percent > 0 && percent < 100)) return undefined;
    const capBlinds = Number(gm.state.settings?.rake_cap_in_bb);
    const blind = gm.state.gameSettings?.big_blind;
    const cap = Number.isFinite(capBlinds) && capBlinds > 0 && Number.isFinite(blind) && blind > 0
      ? Math.floor(capBlinds * blind) : Infinity;
    return { percent, cap };
  }
  function netPot(pot, rake) {
    if (!rake || pot <= 0) return pot;
    return pot - Math.min(rake.cap, Math.floor(pot * rake.percent / 100));
  }
  function showdownLayers(players, hero, opponents, call, rake, responses) {
    if (!hero || !(call > 0) || opponents.length < 2) return [];
    const cap = hero.totalBetsMade + call;
    if (!Number.isFinite(cap)) return [];
    const contributions = players.map(player =>
      Math.min(cap, player === hero ? cap : player.totalBetsMade + (responses?.get(player) ?? 0)));
    if (contributions.some(value => !Number.isFinite(value) || value < 0)) return [];
    const reach = opponents.map(player => {
      const response = responses?.get(player);
      if (response === 0) return 0;
      return Math.min(cap, player.totalBetsMade + (response ?? Math.max(0, player.stack || 0)));
    });
    // Eligibility can change below the next committed contribution when a
    // live opponent can afford only part of the outstanding bet.
    const levels = [...new Set(contributions.concat(reach).filter(value => value > 0))].sort((a, b) => a - b);
    let previous = 0;
    const layers = levels.map(level => {
      const contributors = contributions.filter(value => value >= level).length;
      const amount = (level - previous) * contributors;
      previous = level;
      // A short all-in cannot contest the higher layers.
      const eligible = reach.flatMap((maximum, index) => maximum >= level ? [index] : []);
      return { amount, eligible, contested: contributors > 1 };
    });
    if (!rake) return layers;
    // Apply the table cap once, then apportion the estimated fee across eligible contested layers.
    const contested = layers.reduce((total, layer) => total + (layer.contested ? layer.amount : 0), 0);
    if (contested === 0) return layers;
    const scale = netPot(contested, rake) / contested;
    return layers.map(layer => ({ ...layer, amount: layer.contested ? layer.amount * scale : layer.amount }));
  }
  function layerPayout(layers, comparisons) {
    return layers.reduce((payout, { amount, eligible }) => {
      if (eligible.some(index => comparisons[index] < 0)) return payout;
      return payout + amount / (1 + eligible.filter(index => comparisons[index] === 0).length);
    }, 0);
  }
  function multiwayCallPlan(players, hero, opponents, call, boardLength, rake, seats, defense) {
    if (!hero || call <= 0 || ![0, 3, 4, 5].includes(boardLength) || opponents.length < 2) return undefined;
    const cap = hero.totalBetsMade + call;
    if (!Number.isFinite(cap) || opponents.some(player => !Number.isFinite(player.totalBetsMade) ||
        !Number.isFinite(player.stack))) return undefined;
    const liveBet = Math.max(...opponents.map(player => player.totalBetsMade));
    if (liveBet < cap) return undefined;
    if (players.some(player => !Number.isFinite(player.totalBetsMade) || player.totalBetsMade < 0)) return undefined;
    const pending = opponents.flatMap((player, index) => {
      // Other players must match the live wager even when our all-in covers only part of it.
      const additional = Math.min(liveBet - player.totalBetsMade, player.stack);
      return additional > 0 ? [{ player, index, additional }] : [];
    });
    // At a ten-seat table the hero and the bettor leave at most eight
    // undecided players. A fourth pending player must not erase fold equity.
    if (!pending.length || pending.length > 8) return undefined;
    const heroSeat = Array.isArray(seats) ? seats.indexOf(hero.posType) : -1;
    const positions = new Set([hero.posType, ...pending.map(entry => entry.player.posType)]);
    const ordered = pending.length > 1 && heroSeat >= 0 && positions.size === pending.length + 1 &&
      [...positions].every(position => seats.includes(position));
    if (ordered) {
      const clockwise = player => (seats.indexOf(player.posType) - heroSeat + seats.length) % seats.length;
      pending.sort((a, b) => clockwise(a.player) - clockwise(b.player));
    }
    const baseline = boardLength === 0 ? 0.46 : boardLength === 5 ? 0.43 : 0.37;
    const threshold = (entry, earlierCalls) => {
      const { player, additional } = entry;
      const callerCap = player.totalBetsMade + additional;
      const eligiblePot = players.reduce((sum, other) => {
        const contributed = other === hero ? cap : other === player ? callerCap :
          other.totalBetsMade + (earlierCalls?.get(other) ?? 0);
        return sum + Math.min(callerCap, contributed);
      }, 0);
      const price = additional / eligiblePot;
      const shift = defense ? riverDefenseShift(defense, player.authUserId, price) : 0;
      if (shift) entry.adjusted = true;
      return baseline + 1.05 * price + shift;
    };
    for (const entry of pending) entry.threshold = threshold(entry);
    const thresholds = ordered ? [] : undefined;
    const branches = Array.from({ length: 2 ** pending.length }, (_, mask) => {
      const responses = new Map(pending.map(({ player, additional }, index) =>
        [player, mask & (1 << index) ? additional : 0]));
      if (thresholds) {
        const earlierCalls = new Map();
        thresholds[mask] = pending.map(entry => {
          const price = threshold(entry, earlierCalls);
          earlierCalls.set(entry.player, responses.get(entry.player));
          return price;
        });
      }
      return showdownLayers(players, hero, opponents, call, rake, responses);
    });
    // Precompute eligibility once. Folded contributions stay in the pot,
    // but folded players cannot win any layer, including a side pot.
    const layers = branches.map(branch => branch.map(({ amount, eligible }) => ({
      amount, mask: eligible.reduce((bits, index) => bits | (1 << index), 0),
    })));
    const divisors = new Uint8Array(1 << opponents.length);
    divisors[0] = 1;
    for (let mask = 1; mask < divisors.length; mask++) divisors[mask] = 1 + divisors[mask & (mask - 1)];
    return { pending, layers, thresholds, divisors, mass: new Float64Array(branches.length) };
  }
  function callProbability(strength, threshold, response) {
    if (response?.contested) return 1 / (1 + Math.exp(20 * (threshold - strength)));
    if (response) return response.floor + (0.95 - response.floor) * continueProbability(strength, threshold);
    return 0.10 + 0.85 * continueProbability(strength, threshold);
  }
  function modeledMultiwayPayout(plan, strengths, comparisons) {
    const { pending, layers, thresholds, divisors, mass } = plan;
    // Split each prefix exactly once. Only previous calls affect the price
    // for the next seat. Every element is overwritten on each sampled deal.
    mass[0] = 1;
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i], raw = strengths[entry.index], bit = 1 << i;
      const strength = plan.response ? raw ** plan.response.pendingPower : raw;
      for (let mask = 0; mask < bit; mask++) {
        const threshold = thresholds ? thresholds[mask][i] : entry.threshold;
        const calls = callProbability(strength, threshold, plan.response);
        mass[mask | bit] = mass[mask] * calls;
        mass[mask] *= 1 - calls;
      }
    }
    let beaten = 0, tied = 0;
    for (let i = 0; i < comparisons.length; i++) {
      if (comparisons[i] < 0) beaten |= 1 << i;
      if (comparisons[i] === 0) tied |= 1 << i;
    }
    let expected = 0;
    for (let mask = 0; mask < layers.length; mask++) {
      let payout = 0;
      for (const layer of layers[mask]) {
        if (!(beaten & layer.mask)) payout += layer.amount / divisors[tied & layer.mask];
      }
      expected += mass[mask] * payout;
    }
    return expected;
  }
  const rankValue = { A: 14, K: 13, Q: 12, J: 11 };
  const suitIndex = { clubs: 0, diamonds: 1, hearts: 2, spades: 3 };
  function highestRank(mask) {
    return 31 - Math.clz32(mask);
  }
  function straightHigh(mask) {
    if (mask & (1 << 14)) mask |= 1 << 1;
    const ends = mask & (mask << 1) & (mask << 2) & (mask << 3) & (mask << 4);
    return ends ? highestRank(ends) : 0;
  }
  function blocksHigherStraights(board, hole) {
    const suits = new Uint8Array(4);
    let ranks = 0;
    for (const card of board) {
      const code = rankedCard(card), bit = 1 << (code & 15);
      if ((ranks & bit) || ++suits[code >> 4] >= 3) return false;
      ranks |= bit;
    }
    const blockers = hole.reduce((mask, card) => mask | (1 << (rankedCard(card) & 15)), 0);
    const high = straightHigh(ranks | blockers);
    if (high <= straightHigh(ranks)) return false;
    for (let end = high + 1; end <= 14; end++) {
      const missing = (31 << (end - 4)) & ~ranks;
      const rest = missing & (missing - 1);
      if (!(missing & blockers) && !(rest & (rest - 1))) return false;
    }
    return hole.some(card => straightHigh(ranks | (1 << (rankedCard(card) & 15))) === high);
  }
  function riverDrawPressure(board, hole, made, { strongAction, calls, crowdedLowPairs, knownField }) {
    if (['full_house', 'four_of_a_kind', 'straight_flush'].includes(made)) return false;
    const suits = new Uint8Array(4);
    let ranks = 0, paired = false;
    for (const card of board) {
      const code = rankedCard(card);
      const bit = 1 << (code & 15);
      if (ranks & bit) paired = true;
      ranks |= bit;
      suits[code >> 4]++;
    }
    const suited = Math.max(...suits);
    if (suited >= 4) return true;
    if (made === 'flush') return false;
    if (ranks & (1 << 14)) ranks |= 1 << 1;
    if (crowdedLowPairs && (ranks & (ranks << 1) & (ranks << 2))) return true;
    if (suited >= 3 && strongAction && made !== 'straight') {
      if (made !== 'three_of_a_kind' || calls || !knownField) return true;
      for (let low = 1; low <= 10; low++) {
        const window = (ranks >> low) & 31;
        const rest = window & (window - 1);
        if (rest & (rest - 1)) return true;
      }
      return false;
    }
    if (!paired && suited < 3 && !(calls >= 2 && strongAction && made === 'straight' && !straightHigh(ranks))) return false;
    const high = made === 'straight' ? straightHigh(hole.reduce((mask, card) => mask | (1 << (rankedCard(card) & 15)), ranks)) : 0;
    for (let rank = 2; rank <= 14; rank++) {
      const other = straightHigh(ranks | (1 << rank));
      if (other && other >= high) return true;
    }
    return false;
  }
  // Keep the original base-15 category and five rank digits. Append only
  // the required kickers directly from the rank mask, without temporary arrays.
  function appendKickers(score, mask, count) {
    for (let i = 0; i < count; i++) {
      const rank = highestRank(mask);
      score = score * 15 + rank;
      mask ^= 1 << rank;
    }
    return score;
  }
  function rankedCard(card) {
    return (suitIndex[card.suite] << 4) | (rankValue[card.value] || Number(card.value));
  }
  const sevenRanks = new Uint8Array(7);
  function scoreSeven(cards) {
    for (let i = 0; i < 7; i++) sevenRanks[i] = rankedCard(cards[i]);
    return scoreRankedSeven(sevenRanks);
  }
  const suitCounts = new Uint8Array(4);
  const masks = new Uint16Array(4);
  function scoreRankedSeven(cards) {
    suitCounts.fill(0);
    masks.fill(0);
    let ranks = 0, pairs = 0, trips = 0, quads = 0, flush = -1;
    for (let i = 0; i < cards.length; i++) {
      const bit = 1 << (cards[i] & 15), suit = cards[i] >> 4;
      // Each mask holds ranks seen at least that many times.
      quads |= trips & bit;
      trips |= pairs & bit;
      pairs |= ranks & bit;
      ranks |= bit;
      masks[suit] |= bit;
      if (++suitCounts[suit] === 5) flush = suit;
    }
    if (flush >= 0) {
      const high = straightHigh(masks[flush]);
      if (high) return (8 * 15 + high) * 50625;
    }
    if (quads) return ((7 * 15 + highestRank(quads)) * 15 + highestRank(ranks ^ quads)) * 3375;
    const trip = trips ? highestRank(trips) : 0;
    if (trip) {
      const rest = pairs ^ (1 << trip);
      if (rest) return ((6 * 15 + trip) * 15 + highestRank(rest)) * 3375;
    }
    if (flush >= 0) return appendKickers(5, masks[flush], 5);
    const straight = straightHigh(ranks);
    if (straight) return (4 * 15 + straight) * 50625;
    if (trip) return appendKickers(3 * 15 + trip, ranks ^ (1 << trip), 2) * 225;
    if (!pairs) return appendKickers(0, ranks, 5);
    const first = highestRank(pairs), rest = pairs ^ (1 << first);
    if (!rest) return appendKickers(15 + first, ranks ^ pairs, 3) * 15;
    const second = highestRank(rest);
    return (((2 * 15 + first) * 15 + second) * 15 + highestRank(ranks ^ (1 << first) ^ (1 << second))) * 225;
  }
  function tallyFlopSplit(shares, heroScores, firstPair, secondPair, opponentScore) {
    const first = heroScores[firstPair];
    const second = heroScores[secondPair];
    shares[firstPair] += second > opponentScore ? 2 : Number(second === opponentScore);
    shares[secondPair] += first > opponentScore ? 2 : Number(first === opponentScore);
  }
  function flopShowdownShares(hole, board, deck, deadline) {
    const size = deck.length;
    const rankedDeck = Uint8Array.from(deck, rankedCard);
    const rankedBoard = Uint8Array.from(board, rankedCard);
    const heroScores = new Int32Array(size * size);
    const shares = new Uint16Array(size * size);
    const heroCards = new Uint8Array(7);
    heroCards.set(Uint8Array.from(hole, rankedCard));
    heroCards.set(rankedBoard, 2);
    for (let first = 0; first < size - 1; first++) {
      heroCards[5] = rankedDeck[first];
      for (let second = first + 1; second < size; second++) {
        heroCards[6] = rankedDeck[second];
        heroScores[first * size + second] = scoreRankedSeven(heroCards);
      }
    }
    const opponentCards = new Uint8Array(7);
    opponentCards.set(rankedBoard);
    // All six splits of four unseen cards give the opponent the same seven-card hand.
    for (let a = 0; a < size - 3; a++) {
      if (performance.now() >= deadline) return undefined;
      opponentCards[3] = rankedDeck[a];
      for (let b = a + 1; b < size - 2; b++) {
        opponentCards[4] = rankedDeck[b];
        for (let c = b + 1; c < size - 1; c++) {
          opponentCards[5] = rankedDeck[c];
          for (let d = c + 1; d < size; d++) {
            opponentCards[6] = rankedDeck[d];
            const score = scoreRankedSeven(opponentCards);
            tallyFlopSplit(shares, heroScores, a * size + b, c * size + d, score);
            tallyFlopSplit(shares, heroScores, a * size + c, b * size + d, score);
            tallyFlopSplit(shares, heroScores, a * size + d, b * size + c, score);
          }
        }
      }
    }
    return shares;
  }
  function exactHeadsUpPostflop(hole, board, deck, opponent, profile, ranges, betting, deadline, riverPressure) {
    const flop = board.length === 3;
    const flopShares = flop ? flopShowdownShares(hole, board, deck, deadline) : undefined;
    if (flop && !flopShares) return undefined;
    const rankedDeck = flop ? undefined : Uint8Array.from(deck, rankedCard);
    const riverScores = flop ? undefined : deck.map(river => scoreSeven([...hole, ...board, river]));
    const cards = new Uint8Array(7);
    if (!flop) cards.set(Uint8Array.from(board, rankedCard));
    const runoutsPerHand = flop ? (deck.length - 2) * (deck.length - 3) / 2 : deck.length - 2;
    const action = preflopActions.get(opponent.id);
    const position = preflopPositions.get(opponent.id);
    const raiseLevel = preflopRaiseLevels.get(opponent.id);
    const reraiseCallRatio = preflopReraiseCalls.get(opponent.id);
    // While a raise is available, keep its ordinary response model and
    // separately price a call against a stronger range on the same runouts.
    const stress = betting && ranges.stressTurn;
    let stressWeight = 0, stressShare = 0;
    let outcomeWeight = 0;
    let outcomeShare = 0;
    let minShare = 1;
    let maxShare = 0;
    const groups = betting ? new Map() : undefined;
    const riverShares = riverPressure && new Float64Array(deck.length);
    const beatenOnRiver = riverPressure && new Uint8Array(deck.length);
    for (let first = 0; first < deck.length - 1; first++) {
      for (let second = first + 1; second < deck.length; second++) {
        const other = [deck[first], deck[second]];
        const prior = startingWeight(other, action, position, profile, raiseLevel, reraiseCallRatio) *
          ranges.priorWeight(other, 0);
        const weight = prior * ranges.currentWeight(other, 0, stress);
        let share = (flopShares?.[first * deck.length + second] ?? 0) / 2;
        if (!flop) {
          cards[4] = rankedDeck[first];
          cards[5] = rankedDeck[second];
          for (let river = 0; river < deck.length; river++) {
            if (river === first || river === second) continue;
            cards[6] = rankedDeck[river];
            const opponentScore = scoreRankedSeven(cards);
            const outcome = riverScores[river] > opponentScore ? 1 : riverScores[river] === opponentScore ? 0.5 : 0;
            share += outcome;
            if (riverShares) {
              if (outcome === 0) beatenOnRiver[river] = 1;
              riverShares[river] += outcome * weight;
            }
          }
        }
        const handEquity = share / runoutsPerHand;
        if (stress) {
          const adjusted = prior * ranges.currentWeight(other, 0);
          stressWeight += adjusted;
          stressShare += handEquity * adjusted;
        }
        minShare = Math.min(minShare, handEquity);
        maxShare = Math.max(maxShare, handEquity);
        outcomeShare += handEquity * weight;
        outcomeWeight += weight;
        if (groups) addEquityGroup(groups, ranges.boardLikelihood(other), weight, handEquity);
      }
    }
    const runouts = deck.length * (deck.length - 1) / 2 * runoutsPerHand;
    const protectedEquity = riverShares && riverShares.reduce((sum, share, index) =>
      sum + (beatenOnRiver[index] ? 0 : share), 0) / (outcomeWeight * runoutsPerHand);
    return { value: outcomeShare / outcomeWeight, error: 0,
      turnStress: stressWeight > 0 ? stressShare / stressWeight : undefined,
      runouts, minShare, maxShare, rangeWeighted: Boolean(ranges.current[0]),
      riverPressure, protectedEquity,
      flopTurnGroups: groups && equityGroups(groups, outcomeWeight) };
  }
  const deckSize = 52;
  const showdownOutcomes = [-1, 0, 1];
  function weightedHandPairs(deck, weightOf) {
    const combinations = [];
    for (let first = 0; first < deck.length - 1; first++) {
      for (let second = first + 1; second < deck.length; second++) {
        const cards = [deck[first], deck[second]];
        combinations.push({ cards, a: cards[0].cardID, b: cards[1].cardID,
          firstWeight: weightOf(cards, 0), secondWeight: weightOf(cards, 1) });
      }
    }
    return combinations;
  }
  function threePlayerTally(layers) {
    const shares = showdownOutcomes.map(a => showdownOutcomes.map(b => a < 0 || b < 0 ? 0 : 1 / (1 + Number(a === 0) + Number(b === 0))));
    const payouts = showdownOutcomes.map(a => showdownOutcomes.map(b => layerPayout(layers, [a, b])));
    return { shares, payouts, sumWeight: 0, sumShare: 0, sumPayout: 0, minPayout: Infinity, maxPayout: 0 };
  }
  function tallyThreePlayers(combinations, categoryOf, excluded, tally, groupWeights) {
    const count = groupWeights?.length ?? showdownOutcomes.length;
    const totals = new Float64Array(count);
    const cardWeight = Array.from(totals, () => new Float64Array(deckSize));
    const counts = new Uint16Array(count);
    const cardCount = Array.from(totals, () => new Uint16Array(deckSize));
    const categories = new Int8Array(combinations.length).fill(-1);
    for (let index = 0; index < combinations.length; index++) {
      const { a, b, cards, secondWeight } = combinations[index];
      if (a !== excluded && b !== excluded) {
        const category = categoryOf(cards, index);
        categories[index] = category;
        if (secondWeight > 0) {
          totals[category] += secondWeight;
          cardWeight[category][a] += secondWeight;
          cardWeight[category][b] += secondWeight;
          counts[category]++;
          cardCount[category][a]++;
          cardCount[category][b]++;
        }
      }
    }
    for (let index = 0; index < combinations.length; index++) {
      const { a, b, firstWeight, secondWeight } = combinations[index];
      const category = categories[index];
      if (category < 0 || firstWeight <= 0) continue;
      for (let second = 0; second < count; second++) {
        const overlap = second === category && secondWeight > 0;
        const supported = counts[second] - cardCount[second][a] - cardCount[second][b] + Number(overlap);
        if (supported <= 0) continue;
        // Remove hands sharing either card, then restore the pair that was removed twice.
        const available = totals[second] - cardWeight[second][a] - cardWeight[second][b] +
          (overlap ? secondWeight : 0);
        const weight = firstWeight * available;
        const firstOutcome = category % showdownOutcomes.length;
        const secondOutcome = second % showdownOutcomes.length;
        const payout = tally.payouts[firstOutcome][secondOutcome];
        if (groupWeights) groupWeights[category][second] += weight;
        tally.sumWeight += weight;
        tally.sumShare += weight * tally.shares[firstOutcome][secondOutcome];
        tally.sumPayout += weight * payout;
        tally.minPayout = Math.min(tally.minPayout, payout);
        tally.maxPayout = Math.max(tally.maxPayout, payout);
      }
    }
  }
  function exactPayout(tally, layers) {
    const { sumWeight, sumShare, sumPayout, minPayout, maxPayout } = tally;
    const result = { value: sumShare / sumWeight, error: 0 };
    if (layers.length) Object.assign(result, { callPayout: sumPayout / sumWeight, callError: 0, minPayout, maxPayout });
    return result;
  }
  function threePlayerAssignments(cards) {
    return cards * (cards - 1) * (cards - 2) * (cards - 3) / 4;
  }
  const riverStrengthBands = 5;
  function rankRiverHands(evaluator, board, own, combinations) {
    for (const combo of combinations) combo.riverRank = evaluator.evaluatePlayerHand(combo.cards, board);
    combinations.sort((a, b) => compare(a.riverRank, b.riverRank, evaluator));
    const categories = new Uint8Array(combinations.length);
    let first = 0;
    while (first < combinations.length) {
      const hand = combinations[first].riverRank;
      let end = first + 1;
      while (end < combinations.length && compare(hand, combinations[end].riverRank, evaluator) === 0) end++;
      const percentile = (first + end) / (2 * combinations.length);
      const band = Math.min(riverStrengthBands - 1, Math.floor(percentile * riverStrengthBands));
      const outcome = Math.sign(compare(own, hand, evaluator)) + 1;
      categories.fill(band * showdownOutcomes.length + outcome, first, end);
      first = end;
    }
    return categories;
  }
  function riverResponseGroups(tally, weights) {
    const groups = [];
    for (let first = 0; first < weights.length; first++) {
      for (let second = 0; second < weights.length; second++) {
        const weight = weights[first][second];
        if (!(weight > 0)) continue;
        const firstOutcome = first % showdownOutcomes.length;
        const secondOutcome = second % showdownOutcomes.length;
        groups.push({
          weight: weight / tally.sumWeight,
          strengths: [first, second].map(index => (Math.floor(index / showdownOutcomes.length) + 0.5) / riverStrengthBands),
          singleShares: [firstOutcome / 2, secondOutcome / 2],
          bothShare: tally.shares[firstOutcome][secondOutcome],
        });
      }
    }
    return groups;
  }
  // The last seat has no pending action. Sum its legal weights by outcome
  // after excluding both other hands, instead of looping over a third pair.
  function exactFourRiver(combos, layers, plan, deadline, cards) {
    const pending = plan?.pending ?? [];
    if (pending.length > 2) return;
    const order = pending.map(p => p.index);
    for (let i = 0; i < 3; i++) if (!order.includes(i)) order.push(i);
    const bins = showdownOutcomes.map(() => ({
      sum: 0, card: new Float64Array(52), pair: new Float64Array(52 * 52),
    }));
    for (const hand of combos) {
      const { a, b, outcome, weights, strength } = hand;
      const bin = bins[outcome + 1], w = weights[order[2]];
      bin.sum += w;
      bin.card[a] += w;
      bin.card[b] += w;
      bin.pair[a * 52 + b] = bin.pair[b * 52 + a] = w;
      const prob = (i, mask) => i >= pending.length ? 0 :
        callProbability(strength, plan.thresholds?.[mask][i] ?? pending[i].threshold);
      hand.p = prob(0, 0);
      hand.q = prob(1, 0);
      hand.r = prob(1, 1);
    }
    const branches = plan ? plan.layers.map(branch => branch.map(layer => ({
      amount: layer.amount, eligible: order.filter(i => layer.mask & (1 << i)),
    }))) : [layers];
    const pay = [];
    for (const x of showdownOutcomes) for (const y of showdownOutcomes) for (const z of showdownOutcomes) {
      const cmp = [x, y, z];
      const original = order.map((_, i) => cmp[order.indexOf(i)]);
      const share = cmp.includes(-1) ? 0 : 1 / (1 + cmp.filter(v => v === 0).length);
      const [f, c = f, fc = f, cc = c] = branches.map(branch => layerPayout(branch, original));
      pay.push({ share, f, c, df: fc - f, dc: cc - c });
    }
    const left = new Float64Array(3);
    const card = new Float64Array(3 * 52);
    let mass = 0, equity = 0, payout = 0, assignments = 0;
    const thirdHands = (cards - 4) * (cards - 5) / 2;
    for (let i = 0; i < combos.length; i++) {
      if ((i & 15) === 0 && performance.now() >= deadline) return;
      const first = combos[i], { a, b, p } = first;
      for (let k = 0; k < 3; k++) {
        const bin = bins[k];
        left[k] = bin.sum - bin.card[a] - bin.card[b] + bin.pair[a * 52 + b];
        for (let j = 0; j < 52; j++) {
          card[k * 52 + j] = bin.card[j] - bin.pair[a * 52 + j] - bin.pair[b * 52 + j];
        }
      }
      for (let j = 0; j < combos.length; j++) {
        const second = combos[j], x = second.a, y = second.b;
        if (a === x || b === x || a === y || b === y) continue;
        const wt = first.weights[order[0]] * second.weights[order[1]];
        const off = 9 * (first.outcome + 1) + 3 * (second.outcome + 1);
        assignments += thirdHands;
        for (let k = 0; k < 3; k++) {
          const w = wt * (left[k] - card[k * 52 + x] - card[k * 52 + y] + bins[k].pair[x * 52 + y]);
          if (w <= 0) continue;
          const v = pay[off + k];
          mass += w;
          equity += w * v.share;
          payout += w * ((1 - p) * (v.f + second.q * v.df) + p * (v.c + second.r * v.dc));
        }
      }
    }
    if (mass > 0 && Number.isFinite(payout)) return {
      value: equity / mass, callPayout: payout / mass, error: 0, callError: 0, assignments,
    };
  }
  function exactThreePlayerRiver(evaluator, hole, board, deck, weightOf, layers, includeResponses = false) {
    const own = evaluator.evaluatePlayerHand(hole, board);
    const tally = threePlayerTally(layers);
    const combinations = weightedHandPairs(deck, weightOf);
    if (!includeResponses) {
      tallyThreePlayers(combinations,
        cards => Math.sign(compare(own, evaluator.evaluatePlayerHand(cards, board), evaluator)) + 1, undefined, tally);
      return { ...exactPayout(tally, layers), assignments: threePlayerAssignments(deck.length) };
    }
    const categories = rankRiverHands(evaluator, board, own, combinations);
    const count = riverStrengthBands * showdownOutcomes.length;
    const weights = Array.from({ length: count }, () => new Float64Array(count));
    tallyThreePlayers(combinations, (_cards, index) => categories[index], undefined, tally, weights);
    return { ...exactPayout(tally, layers), assignments: threePlayerAssignments(deck.length),
      threePlayerRiverGroups: riverResponseGroups(tally, weights) };
  }
  function exactThreePlayerTurn(hole, board, deck, weightOf, layers, deadline = Infinity) {
    if (performance.now() >= deadline) return undefined;
    const combinations = weightedHandPairs(deck, weightOf);
    const tally = threePlayerTally(layers);
    const runout = [...board, undefined, undefined, undefined];
    for (const river of deck) {
      if (performance.now() >= deadline) return undefined;
      const own = scoreSeven([...hole, ...board, river]);
      runout[4] = river;
      tallyThreePlayers(combinations, cards => {
        runout[5] = cards[0];
        runout[6] = cards[1];
        return Math.sign(own - scoreSeven(runout)) + 1;
      }, river.cardID, tally);
    }
    return { ...exactPayout(tally, layers), turnAllIn: true, runouts: deck.length * threePlayerAssignments(deck.length - 1) };
  }
  function threePlayerBettingEnds(hero, opponents, call) {
    if (!hero || !(call > 0) || !Number.isFinite(hero.stack)) return false;
    const target = hero.totalBetsMade + call;
    if (!Number.isFinite(target) || opponents.some(player => !Number.isFinite(player.stack) ||
        (player.stack > 0 && !(player.totalBetsMade >= target)))) return false;
    return Number(hero.stack > call) + opponents.filter(player => player.stack > 0).length <= 1;
  }
  function startingRange(deck, weightOf) {
    const pairWeight = new Float64Array(deckSize * deckSize);
    const cardWeight = new Float64Array(deckSize);
    let total = 0;
    let maxWeight = 0;
    for (let first = 0; first < deck.length - 1; first++) {
      for (let second = first + 1; second < deck.length; second++) {
        const a = deck[first];
        const b = deck[second];
        const weight = weightOf([a, b]);
        if (!Number.isFinite(weight) || weight < 0) throw Error("Invalid range weight.");
        maxWeight = Math.max(maxWeight, weight);
        pairWeight[a.cardID * deckSize + b.cardID] = weight;
        pairWeight[b.cardID * deckSize + a.cardID] = weight;
        cardWeight[a.cardID] += weight;
        cardWeight[b.cardID] += weight;
        total += weight;
      }
    }
    if (!(total > 0)) throw Error("Empty opponent range.");
    return { pairWeight, cardWeight, total, maxWeight };
  }
  function availableRangeWeight(range, blocked) {
    let total = range.total;
    for (let index = 0; index < blocked.length; index++) {
      const card = blocked[index];
      total -= range.cardWeight[card];
      // A pair containing two blocked cards was subtracted twice.
      for (let other = 0; other < index; other++) {
        total += range.pairWeight[card * deckSize + blocked[other]];
      }
    }
    return total;
  }
  function drawStartingPair(deck, range, available, random) {
    for (let attempt = 0; attempt < 48; attempt++) {
      const first = Math.floor(random() * deck.length);
      let second = Math.floor(random() * (deck.length - 1));
      if (second >= first) second++;
      if (!range || random() * range.maxWeight < range.pairWeight[deck[first].cardID * deckSize + deck[second].cardID]) {
        return [first, second];
      }
    }
    // If rejection sampling runs long, draw from the same weighted range directly.
    let target = random() * available;
    let last;
    for (let first = 0; first < deck.length - 1; first++) {
      for (let second = first + 1; second < deck.length; second++) {
        const weight = range.pairWeight[deck[first].cardID * deckSize + deck[second].cardID];
        if (weight <= 0) continue;
        last = [first, second];
        target -= weight;
        if (target < 0) return last;
      }
    }
    if (!last) throw Error('No available opponent hand in the starting range.');
    return last;
  }
  function dealStartingHands(deck, ranges, random = Math.random) {
    const remaining = deck.slice();
    const blocked = [];
    let weight = 1;
    const hands = ranges.map(range => {
      const available = range ? availableRangeWeight(range, blocked) : undefined;
      // Cancel proposal normalizers that depend on the cards dealt to earlier seats.
      if (range) weight *= available / range.total;
      const [first, second] = drawStartingPair(remaining, range, available, random);
      const hand = [remaining[first], remaining[second]];
      blocked.push(hand[0].cardID, hand[1].cardID);
      remaining.splice(Math.max(first, second), 1);
      remaining.splice(Math.min(first, second), 1);
      return hand;
    });
    return { hands, weight, remaining };
  }
  function earlierPosteriorSignal(ranges, index) {
    return Boolean(ranges.historyStreets || ranges.current[index] || ranges.riverCallers?.[index]);
  }
  // Self-normalized importance-sampling standard error. Use squared weights
  // on residuals, rather than assuming that weights and outcomes are independent.
  function weightedRatioError(mean, sumWeight, squaredWeight, weightedSquareFirst, weightedSquareSecond, samples) {
    if (!(sumWeight > 0) || samples < 2) return Infinity;
    const residual = Math.max(0, weightedSquareSecond - 2 * mean * weightedSquareFirst + mean * mean * squaredWeight);
    return Math.sqrt(residual * samples / (samples - 1)) / sumWeight;
  }
  function callerWeight(caller, strength) {
    const weight = caller.weight ?? 0.15;
    return 1 - weight + weight * continueProbability(strength, caller.threshold);
  }
  // Estimate each band's current mass on the public board before applying
  // hero blockers and earlier streets. A partial pass must never change play.
  function calibrateRaise(ranges, reads, index, deck, deadline) {
    const read = reads[index];
    if (!(read?.samples >= 12 && read.center > 0 && read.center < 1 && deck.length === 47)) return;
    const mass = [0, 0, 0];
    for (let i = 0; i < deck.length - 1; i++) {
      if (performance.now() >= deadline) return;
      for (let j = i + 1; j < deck.length; j++) {
        const cards = [deck[i], deck[j]];
        const strength = ranges.riverStrength(cards);
        const band = strength <= 1 / 3 ? 0 : strength < 0.85 ? 1 : 2;
        mass[band] += raiseWeight(ranges.currentWeight(cards, index), strength, read);
      }
    }
    if (mass.some(m => !(m > 0))) return;
    const total = mass[0] + mass[1] + mass[2];
    const strong = read.strong ?? mass[2] / (mass[1] + mass[2]);
    const value = 1 - read.center;
    const target = [read.center, value * (1 - strong), value * strong];
    read.scale = target.map((p, band) => Math.max(0.4, Math.min(2.5, p * total / mass[band])));
  }
  function raiseWeight(likelihood, strength, read) {
    if (strength <= 1 / 3 && read) return likelihood * (3 * read.center / (1 - read.center));
    const polar = Math.max(0, 2 * (read?.strong ?? 0.5) - 1);
    const base = 0.8 * Math.min(1, 0.12 / (read?.center || 0.12));
    const discount = base + (1 - base) * polar;
    return likelihood * (1 - discount * (1 - continueProbability(strength, 0.78 + 0.07 * polar)));
  }
  function postflopWeight(ranges, reads, hand, index) {
    const prior = ranges.historyStreets ? ranges.priorWeight(hand, index) : 1;
    const caller = ranges.riverCallers?.[index];
    if (caller) {
      // Condition on the actual call once. Keep a floor for loose calls,
      // shared-board hands and traps. Do not count that player as the bettor.
      const strength = (ranges.riverStrength || ranges.boardLikelihood)(hand);
      if (ranges.priceLeadCalls) {
        const adjusted = ranges.response ? strength ** ranges.response.paidPower : strength;
        return prior * callProbability(adjusted, caller.threshold, ranges.response);
      }
      return prior * callerWeight(caller, strength) * (caller.adjust?.[callBand(strength)] ?? 1);
    }
    if (!ranges.current[index]) return prior;
    const likelihood = ranges.currentWeight(hand, index);
    const read = reads[index];
    const strength = ranges.riverStrength?.(hand);
    if (strength != null && ranges.current[index].raiseLevel >= 2) {
      const band = strength <= 1 / 3 ? 0 : strength < 0.85 ? 1 : 2;
      return prior * (raiseWeight(likelihood, strength, read) * (read?.scale?.[band] ?? 1));
    }
    const weak = read && (strength != null ? strength <= 1 / 3 : likelihood < 0.3);
    const base = likelihood * (weak ? 3 * read.center / (1 - read.center) : 1);
    if (read?.leadExponent && strength != null) {
      const n = read.leadExponent;
      const polarized = weak ? 3 * read.center : (1 - read.center) * (n + 1) * strength ** n;
      return prior * (0.15 * base + 0.85 * polarized);
    }
    return prior * base;
  }
  function proveRiverHand(evaluator, hole, board, deck) {
    const own = evaluator.evaluatePlayerHand(hole, board);
    let canWin = false, canTie = false;
    for (let first = 0; first < deck.length - 1; first++) {
      for (let second = first + 1; second < deck.length; second++) {
        const opponent = evaluator.evaluatePlayerHand([deck[first], deck[second]], board);
        const result = compare(own, opponent, evaluator);
        if (result < 0) return { riverUnbeatable: false, riverCanWin: false };
        if (result > 0) canWin = true;
        if (result === 0) canTie = true;
      }
    }
    return { riverUnbeatable: true, riverCanWin: canWin, riverCanTie: canTie };
  }
  function canModelMatchedThreePlayerPot(players, hero, opponents, call) {
    if (opponents.length !== 2 || !(hero?.stack > call)) return false;
    const level = hero.totalBetsMade + call;
    if (!Number.isFinite(level) || !opponents.every(player => Number.isFinite(player.stack) && player.stack > 0 &&
        Math.abs(player.totalBetsMade - level) <= 1e-6)) return false;
    return players.every(player => player === hero || (Number.isFinite(player.totalBetsMade) && player.totalBetsMade <= level + 1e-6));
  }
  function addEquityGroup(groups, strength, weight, share) {
    const group = groups.get(strength) || { sum: 0, weight: 0 };
    group.sum += weight * share;
    group.weight += weight;
    groups.set(strength, group);
  }
  function equityGroups(groups, sumWeight) {
    return [...groups].map(([strength, group]) => ({
      strength, weight: group.weight / sumWeight, share: group.sum / group.weight,
    }));
  }
  // BEGIN PREFLOP RESEARCH MODEL v1.61
  // Restricted heads-up shove/fold equilibrium; 169 classes with exact card-removal
  // probabilities and 2,000 sampled runouts per distinct class pairing. No antes/ICM.
  // The equilibrium is a prior, NOT an assumption that a human follows the chart.
  const huPushFold = [{"depth":2,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0]},{"depth":3,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,1.0,1.0,0.037173,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.569209,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":4,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":5,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,0.186406,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.706243,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":6,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":7,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":8,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.324596,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,1.0,1.0,0.726467,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.806677,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,0.281478,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":9,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,0.008936,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.383583,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":10,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":11,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]},{"depth":12,"shove":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0],"call":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,1.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0,0.0,1.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1.0]}];
  function huHandClass(cards) {
    if (!Array.isArray(cards) || cards.length !== 2) return -1;
    const ranks = 'AKQJT98765432';
    const rank = card => {
      const value = String(card?.value).toUpperCase().replace(/^10$/, 'T');
      return value.length === 1 ? ranks.indexOf(value) : -1;
    };
    const a = rank(cards[0]), b = rank(cards[1]);
    const suits = ['clubs', 'diamonds', 'hearts', 'spades'];
    if (a < 0 || b < 0 || !cards.every(c => suits.includes(c?.suite)) ||
        (a === b && cards[0].suite === cards[1].suite)) return -1;
    const low = Math.min(a,b), high = Math.max(a,b);
    return cards[0].suite === cards[1].suite ? low * 13 + high : high * 13 + low;
  }
  function huStrategyFrequency(depth, cards, kind) {
    const c = huHandClass(cards);
    if (c < 0 || !Number.isFinite(depth) || depth < 2 || depth > 12 || !['shove','call'].includes(kind)) return undefined;
    const floor = Math.floor(depth), ceil = Math.ceil(depth);
    const a = huPushFold[floor - 2][kind][c], b = huPushFold[ceil - 2][kind][c];
    return a + (depth - floor) * (b - a);
  }
  function huOpenShoveInfo(gm, hero, opponents, call) {
    const state = gm?.state;
    const blind = state?.gameSettings?.big_blind;
    if (!(blind > 0) || !Number.isFinite(blind) || !hero || opponents.length !== 1 ||
        !Array.isArray(state.players) || state.tournamentId || !(call > 0) ||
        state.tableData?.totalRaisesDone !== 1 || tableRake(gm)) return undefined;
    const villain = opponents[0];
    // Do not apply a heads-up solution to a table reduced to two players by folds.
    const dealt = state.players.filter(p => ['playing','folded'].includes(p.playState) || p.totalBetsMade > 0);
    if (dealt.length !== 2 || !dealt.includes(hero) || !dealt.includes(villain) ||
        state.dealerSeatPos !== state.smallBlindSeatPos || !state.bigBlindSeatPos ||
        hero.posType !== state.bigBlindSeatPos || villain.posType !== state.smallBlindSeatPos ||
        hero.turnsMadeThisStage !== 0 || villain.turnsMadeThisStage !== 1 ||
        !['raise','all_in'].includes(villain.thisStageActionDone) || villain.stack !== 0 ||
        hero.totalStageBetsMade !== blind || hero.totalBetsMade !== blind ||
        villain.totalBetsMade !== villain.totalStageBetsMade ||
        !(villain.totalBetsMade > blind) || !Number.isFinite(villain.totalBetsMade) ||
        !Number.isFinite(hero.stack) || hero.stack < call ||
        call !== Math.min(hero.stack, villain.totalBetsMade - blind)) return undefined;
    // An over-covering shove is not treated as the same strategy as a matched-stack shove.
    if (villain.totalBetsMade > hero.stack + blind) return undefined;
    const depth = villain.totalBetsMade / blind;
    if (!(depth >= 2 && depth <= 12)) return undefined;
    return {depth};
  }
  function huShoveWeight(info, cards) {
    const frequency = huStrategyFrequency(info.depth, cards, 'shove');
    // A positive floor avoids inventing certainty about an unfamiliar opponent.
    return frequency === undefined ? 1 : 0.20 + 0.80 * frequency;
  }
  // END PREFLOP RESEARCH MODEL v1.61
  function preflopShoveExponent(players, hero, opponent, call, blind, profile) {
    if (!hero || opponent.stack !== 0 || !(call > 0 && blind > 0 && hero.totalBetsMade > blind) ||
        preflopActions.get(opponent.id) !== 'raise' || !(preflopRaiseLevels.get(opponent.id) >= 2)) return 1;
    // Reconstruct the pot after the aggressor matched our last wager. A
    // covering shove only threatens the amount we can actually call.
    let matched = 2 * hero.totalBetsMade;
    for (const player of players) {
      if (player === hero || player === opponent) continue;
      if (!(player.totalBetsMade >= 0 && player.totalBetsMade <= hero.totalBetsMade)) return 1;
      matched += player.totalBetsMade;
    }
    if (call <= matched) return 1;
    const pressure = Math.min(1, 0.5 * Math.log2(call / matched));
    const frequency = profile?.raises ?? 0.20;
    const discount = 0.20 / Math.max(0.20, frequency);
    return 1 + pressure * discount;
  }
  function equity(gm, hole, board, opponents, call = 0, hero, deadline = Infinity) {
    const evaluator = gm.handsEvaluator;
    const deck = remainingDeck(gm, hole, board);
    // Never reject a river call before its payout is calculated. The size of
    // the remaining stack is not itself evidence that a call has negative EV.
    const riverProof = board.length === 5 && opponents.length > 1
      ? proveRiverHand(evaluator, hole, board, deck) : undefined;
    const reads = loadReads(preflopReadsKey);
    const blind = gm.state.gameSettings?.big_blind;
    const profiles = opponents.map(player => {
      if (!preflopActions.has(player.id)) return undefined;
      const group = openingGroup(gm, player);
      const raiseTo = group && blind > 0 && preflopRaiseLevels.get(player.id) === 1 &&
        player.stack + player.totalBetsMade >= 15 * blind ? preflopRaiseAmounts.get(player.id) / blind : undefined;
      return preflopProfile(player, reads, group, raiseTo);
    });
    const preflopReadSamples = Math.max(0, ...profiles.map(profile => profile?.samples || 0));
    const pressure = lateCallPressure(gm, hero, opponents, board, call);
    const ranges = postflopRanges(board, opponents, evaluator, call, pressure);
    const { historyStreets, pricedCalls, observedPostflopReraise, relevantStyle } = ranges;
    const rangeNotes = { priceRatio: pressure?.ratio, frequentTurnBettor: ranges.frequentTurnBettor, preflopReadSamples, historyStreets, pricedCalls, observedPostflopReraise, relevantStyle,
      namedProfile: profiles.find(profile => profile?.name),
      tightLargeOpen: profiles.find(profile => profile?.openPressure > 0.1),
      observedReRaise: opponents.some(player => preflopRaiseLevels.get(player.id) >= 2),
      observedReraiseCall: opponents.some(player => preflopReraiseCalls.has(player.id)) };
    const now = performance.now();
    const budget = thinkingBudget(opponents.length, deadline, now);
    const until = Math.min(now + budget.equityMs, deadline);
    const flopOrTurn = board.length === 3 || board.length === 4;
    const standardDeck = deck.length === 50 - board.length &&
      Object.keys(gm.cards.cardOrderSuits).every(suit => Object.hasOwn(suitIndex, suit)) &&
      gm.cards.cardValues.every(rank => Object.hasOwn(rankValue, rank) || /^(?:[2-9]|10)$/.test(rank));
    if (opponents.length === 1 && flopOrTurn && standardDeck && (board.length === 4 || until - now >= 100)) {
      const opponent = opponents[0];
      const betting = hero?.stack > call && opponent.stack > 0;
      const riverPressure = betting && board.length === 4 ? riverPressureRead(opponent) : undefined;
      const result = exactHeadsUpPostflop(hole, board, deck, opponent, profiles[0], ranges, betting,
        Math.min(now + 400, until), riverPressure);
      if (result) {
        const allIn = call > 0 && (opponent.stack === 0 || (Number.isFinite(hero?.stack) && hero.stack <= call));
        if (allIn) result[board.length === 3 ? 'flopAllIn' : 'turnAllIn'] = true;
        return { ...result, ...rangeNotes };
      }
    }
    if (deck.length === 45 && board.length === 5 && opponents.length === 1) {
      const opponent = opponents[0];
      const observed = ranges.current[0];
      const aggressive = call > 0 || Boolean(observed);
      // Leave most of the clock budget to the existing hero-equity and EV code.
      const responseEquities = until - performance.now() > 140
        ? riverOpponentEquities(evaluator, board, remainingDeck(gm, [], board), Math.min(until - 100, performance.now() + 120))
        : undefined;
      const result = riverEquity(evaluator, hole, board, deck, {
        action: preflopActions.get(opponent.id),
        responseEquities,
        facingBet: aggressive,
        position: preflopPositions.get(opponent.id),
        model: aggressive ? bluffModel(opponent.authUserId, observed?.spot ?? 'heads-up', observed?.size) : undefined,
        profile: profiles[0],
        priorWeight: historyStreets ? cards => ranges.priorWeight(cards, 0) : undefined,
        raiseLevel: preflopRaiseLevels.get(opponent.id),
        reraiseCallRatio: preflopReraiseCalls.get(opponent.id),
      });
      return { ...result, ...rangeNotes, riverUnbeatable: result.minShare >= 0.5, riverCanWin: result.maxShare > 0.5 };
    }
    let score = 0;
    let squares = 0;
    let squareFirst = 0;
    let sumWeight = 0;
    let squaredWeight = 0;
    let payout = 0;
    let payoutSquares = 0;
    let payoutSquareFirst = 0;
    const rake = tableRake(gm);
    const layers = showdownLayers(gm.state.players, hero, opponents, call, rake);
    const raisedPreflop = board.length === 0 && call > 0 && gm.state.tableData?.totalRaisesDone > 0;
    const multiRiver = board.length === 5 && call > 0 && opponents.length >= 2 && opponents.length <= 9;
    const defense = multiRiver ? loadReads(postflopReadsKey) : undefined;
    const callPlan = (board.length >= 3 || raisedPreflop) ? multiwayCallPlan(gm.state.players, hero, opponents, call, board.length,
      rake, opponents.length > 2 && call > 0 ? gm.game?.getPlayerPositions?.() : undefined, defense) : undefined;
    let observedCalls = 0, defenseReads = 0, raiseCalls = 0, shownCallReads = 0;
    let callerStrength = raisedPreflop ? preflopResponseStrength : ranges.boardLikelihood;
    let leadIndex = -1;
    if (multiRiver) {
      defenseReads = callPlan?.pending.filter(entry => entry.adjusted).length || 0;
      ranges.riverCallers = opponents.map((p, index) => {
        if (ranges.current[index] || !['call', 'all_in'].includes(p.thisStageActionDone)) return;
        const matched = riverMatches.get(p.authUserId);
        if (matched && matched.turns === p.turnsMadeThisStage) {
          observedCalls++;
          raiseCalls++;
          return { threshold: 0.52 + 1.05 * matched.price, weight: matched.bet ? 0.72 : 0.55 };
        }
        const seen = riverDefenses.get(p.authUserId);
        if (!seen?.called) return;
        const shift = riverDefenseShift(defense, p.authUserId, seen.price);
        observedCalls++;
        if (shift) defenseReads++;
        // A loose caller conveys less information. Avoid concentrating
        // the range too far on a single observation.
        const n = defense[riverDefenseKey(p.authUserId, seen.price)]?.total;
        const confidence = n > 0 ? n / (n + 8) : 0;
        return { threshold: 0.43 + 1.05 * seen.price + shift, weight: 0.15 + 0.20 * confidence + shift };
      });
      const weightActions = observedCalls || ranges.current.some(bet => bet?.raiseLevel >= 2);
      const pricePending = callPlan && opponents.length >= 3;
      if (callPlan?.pending.length >= 2 && !pressure?.raised && !(gm.state.tableData?.totalRaisesDone >= 2) &&
          ranges.current.filter(Boolean).length === 1) {
        leadIndex = ranges.current.findIndex(bet => pricedRiverLead(bet) && !(bet.raiseLevel >= 2));
      }
      if (standardDeck && (weightActions || pricePending) && until - performance.now() > (weightActions ? 160 : 350)) {
        const table = riverOpponentEquities(evaluator, board, remainingDeck(gm, [], board),
          Math.min(until - 120, performance.now() + 100));
        if (table) {
          const strength = cards => table[cards[0].cardID * 52 + cards[1].cardID];
          if (weightActions || leadIndex >= 0) ranges.riverStrength = strength;
          if (pricePending && table.some(value => value > 0.5)) callerStrength = strength;
          if (raiseCalls && opponents.length >= 3) ranges.callTable = table;
        }
      }
    }
    const rangeWeighted = ranges.current.some(Boolean);
    const riverReads = board.length === 5 ? opponents.map((player, index) =>
      ranges.current[index] ? bluffModel(player.authUserId, ranges.current[index].spot ?? 'multiway', ranges.current[index].size,
        index === leadIndex && ranges.current[index].fieldSize >= 7) : null) : [];
    if (ranges.riverStrength && leadIndex >= 0) {
      ranges.priceLeadCalls = observedCalls > 0 && !raiseCalls;
      const lead = riverReads[leadIndex];
      const n = Math.min(opponents.length, callPlan.pending.length + 1 + observedCalls);
      lead.leadExponent = n;
      const v = lead.leadValue ?? defense[readKey(opponents[leadIndex].authUserId, 'river lead value ' + lead.size)];
      if (v?.total >= 8 && Number.isFinite(v.total) && Number.isFinite(v.strong) && v.strong >= 0 && v.strong <= v.total) {
        const thinEvidence = (v.total - v.strong) * Math.log(0.60 / 0.30) + v.strong * Math.log(0.40 / 0.70);
        const thin = n >= 6 && lead.samples >= 12 && lead.center >= 0.25 && thinEvidence >= Math.log(20);
        if (v.total >= 12 || thin) {
          const prior = thin ? Math.min(16, v.total / 3) : 16;
          const middle = (prior * 0.85 ** (n + 1) + v.total - v.strong) / (prior + v.total);
          lead.leadExponent = Math.max(1, Math.min(n + 2, Math.log(middle) / Math.log(0.85) - 1));
        }
      }
      if (n >= 6 && lead.leadValue?.total >= 4 && v.recentStrong > 1 / 3) {
        const made = evaluator.evaluatePlayerHand(hole, board).winType;
        const exposed = observedCalls && !['two_pair', 'three_of_a_kind', 'straight', 'flush', 'full_house', 'four_of_a_kind', 'straight_flush'].includes(made);
        const supported = lead.samples && !exposed && v.total - v.strong >= v.shown / 3;
        const knownField = callPlan.pending.every(entry => entry.adjusted);
        const direct = observedCalls && knownField;
        const recent = Math.min(1, Math.max(0, (v.recentMiddle - (direct ? 0.20 : 1 / 3)) * 15));
        const weakRun = v.repeatedWeak && observedCalls < 2;
        const relief = supported ? (weakRun ? 1 : recent) : 0;
        ranges.confirmedLead = supported && recent === 1;
        const crowded = observedCalls >= 2 && lead.size === 'overbet';
        const strongAction = v.recentStrong >= 0.5 || crowded;
        const top = Math.max(...board.map(c => rankedCard(c) & 15));
        const belowTop = made === 'two_pair' && !hole.some(c => (rankedCard(c) & 15) === top);
        const weakPairs = belowTop && (observedCalls || (lead.size === 'overbet' && v.recentStrong >= 2 / 3));
        const bottomTwo = belowTop && observedCalls && v.recentStrong >= 0.5 &&
          hole.every(c => board.some(b => b.value === c.value) &&
            board.filter(b => (rankedCard(b) & 15) > (rankedCard(c) & 15)).length >= 3);
        const sharedPair = made === 'two_pair' && !belowTop && !observedCalls &&
          new Set(board.map(c => rankedCard(c) & 15)).size === 4 &&
          hole.some(c => (rankedCard(c) & 15) <= 11 && !board.some(b => (rankedCard(b) & 15) === (rankedCard(c) & 15)));
        const bluffCatcher = bottomTwo || ((made === 'one_pair' || weakPairs) && v.recentMiddle < 1 / 3) ||
          (sharedPair && !ranges.confirmedLead);
        const trusted = supported && (direct || (v.repeatedWeak && made !== 'three_of_a_kind'));
        const boardDriven = observedCalls >= 2 && v.recentStrong >= 0.5 && (
          (made === 'full_house' && board.some(c => board.filter(b => b.value === c.value).length >= 3)) ||
          (made === 'flush' && board.some(c => board.filter(b => b.suite === c.suite).length >= 4)));
        const contested = !riverProof.riverUnbeatable && (bluffCatcher || boardDriven || (!trusted &&
          (strongAction || lead.center < 1 / 3) && riverDrawPressure(board, hole, made, {
            strongAction, calls: observedCalls, crowdedLowPairs: crowded && belowTop, knownField: knownField && !lead.samples,
          })));
        const field = contested ? n : 1 + (n - 1) * Math.min(1, 3 * v.recentStrong - 1) * (1 - relief);
        const splitRisk = contested && made === 'straight' && observedCalls >= 2 && v.total > v.strong &&
          blocksHigherStraights(board, hole);
        const set = contested && made === 'three_of_a_kind' && observedCalls === 1 &&
          hole[0].value === hole[1].value && board.some(c => board.filter(b => b.suite === c.suite).length === 3);
        const paidField = set ? Math.sqrt(field) : contested && !splitRisk ? field : field ** (1 / Math.max(1, observedCalls));
        if (contested) lead.leadExponent = n;
        ranges.response = { floor: 0.10 / paidField, paidPower: paidField ** 0.25, contested: contested && !splitRisk };
        callPlan.response = { floor: 0.10 / field, pendingPower: set ? 1 : Math.sqrt(field), contested };
        if (!lead.samples && v.strong >= 4) lead.center = (2 + v.shown - v.total) / (8 + v.shown);
      }
    }
    // Frequent bluffs alone do not imply thin value raises. Use only
    // non-weak hands shown by the same raiser in this size class.
    if (ranges.callTable) {
      const top = Math.max(...opponents.map(p => p.totalStageBetsMade));
      const i = riverReads.findIndex((read, j) => read?.spot === 'multiway raise' &&
        read.size && opponents[j].totalStageBetsMade === top);
      const read = riverReads[i];
      if (read) {
        const v = defense[raiseValueKey(opponents[i].authUserId, read.size)];
        if (v?.total >= 12 && Number.isFinite(v.total) && Number.isFinite(v.strong) && v.strong >= 0 && v.strong <= v.total)
          read.strong = (6 + v.strong) / (12 + v.total);
      }
      let selective = 0;
      const bluffRead = read?.samples >= 12 && read.low > 0.25;
      ranges.riverCallers.forEach((caller, j) => {
        const id = opponents[j].authUserId;
        const match = riverMatches.get(id);
        if (!caller || !match || match.turns !== opponents[j].turnsMadeThisStage) return;
        const history = defense[raiseCallKey(id, match)];
        caller.adjust = callerAdjustment(history, caller, ranges.callTable, bluffRead);
        if (caller.adjust) {
          shownCallReads++;
          if (history.low <= 0.10 * history.total) selective++;
        }
      });
      // Only tighten against two selective full callers and a raiser who
      // has shown predominantly strong value at this size.
      if (opponents.length === 3 && selective === 2 && raiseCalls === 2 && read?.strong >= 0.7 &&
          read.center <= 0.25 && until - performance.now() > 300) {
        calibrateRaise(ranges, riverReads, i, remainingDeck(gm, [], board),
          Math.min(until - 260, performance.now() + 40));
      }
    }
    const multiwayNotes = { calibratedRaise: riverReads.some(read => read?.scale), observedCalls, defenseReads, raiseCalls, shownCallReads, rangeWeighted, ...rangeNotes, ...riverProof, pendingCallCount: callPlan?.pending.length,
      leadHistory: riverReads[leadIndex]?.leadValue, confirmedLead: ranges.confirmedLead, multiwayReadSamples: Math.max(0, ...riverReads.map(read => read?.samples || 0)) };
    const exactRiver = board.length === 5 && deck.length === 45;
    const closedThreePlayerTurn = opponents.length === 2 && board.length === 4 && standardDeck &&
      threePlayerBettingEnds(hero, opponents, call);
    const exactTurn = closedThreePlayerTurn && until - now >= 240;
    if (opponents.length === 2 && (exactRiver || exactTurn)) {
      const weightOf = (hand, index) => {
        const player = opponents[index];
        return startingWeight(hand, preflopActions.get(player.id), preflopPositions.get(player.id), profiles[index],
          preflopRaiseLevels.get(player.id), preflopReraiseCalls.get(player.id)) *
          postflopWeight(ranges, riverReads, hand, index);
      };
      const raiseResponses = exactRiver && canModelMatchedThreePlayerPot(gm.state.players, hero, opponents, call);
      const result = exactRiver ? exactThreePlayerRiver(evaluator, hole, board, deck, weightOf, layers, raiseResponses || Boolean(callPlan)) :
        exactThreePlayerTurn(hole, board, deck, weightOf, layers, until - 75);
      if (callPlan && exactRiver) {
        result.callPayout = result.threePlayerRiverGroups.reduce((sum, group) => sum + group.weight *
          modeledMultiwayPayout(callPlan, group.strengths, group.singleShares.map(share => 2 * share - 1)), 0);
        delete result.minPayout;
        delete result.maxPayout;
        if (!raiseResponses) delete result.threePlayerRiverGroups;
      }
      if (result) return { ...result, ...multiwayNotes };
    }
    let samples = 0;
    const wideRows = canModelWidePot(gm.state.players, hero, opponents, call) ? [] : undefined;
    // Keep the funded raise search and reserve time for the sampled fallback.
    if (exactRiver && standardDeck && opponents.length === 3 && layers.length && !wideRows &&
        until - performance.now() > 240) {
      const limit = Math.min(until - 160, performance.now() + 360);
      const weightOf = (cards, i) => {
        const id = opponents[i].id;
        return startingWeight(cards, preflopActions.get(id), preflopPositions.get(id), profiles[i],
          preflopRaiseLevels.get(id), preflopReraiseCalls.get(id)) * postflopWeight(ranges, riverReads, cards, i);
      };
      const combos = weightedHandPairs(deck, weightOf);
      const own = scoreSeven([...hole, ...board]);
      for (const hand of combos) {
        if (performance.now() >= limit) break;
        hand.weights = [hand.firstWeight, hand.secondWeight, weightOf(hand.cards, 2)];
        hand.outcome = Math.sign(own - scoreSeven([...hand.cards, ...board]));
        hand.strength = callPlan ? callerStrength(hand.cards) : 0;
      }
      if (performance.now() < limit) {
        const result = exactFourRiver(combos, layers, callPlan, limit, deck.length);
        if (result) return { ...result, ...multiwayNotes };
      }
    }
    const canLimp = board.length === 0 && call > 0 && opponents.length === 1 && hero?.stack > call &&
      opponents[0].stack > 0 && positionOf(gm, hero) === 'BTN/SB' && positionOf(gm, opponents[0]) === 'BB' &&
      gm.state.tableData?.totalRaisesDone === 0 && opponents[0].totalBetsMade === blind && hero.totalBetsMade + call === blind;
    const preflopGroups = board.length === 0 &&
      opponents.length === 1 && hero?.stack > call && opponents[0].stack > 0 ? new Map() : undefined;
    const limpGroups = canLimp ? new Map() : undefined;
    const flopTurnGroups = flopOrTurn && opponents.length === 1 &&
      hero?.stack > call && opponents[0].stack > 0 ? new Map() : undefined;
    const threePlayerGroups = (board.length === 0 || flopOrTurn) &&
      canModelMatchedThreePlayerPot(gm.state.players, hero, opponents, call) ? new Map() : undefined;
    const shovePrior = board.length === 0 && standardDeck ? huOpenShoveInfo(gm, hero, opponents, call) : undefined;
    const posteriorProposals = [];
    const startingRanges = opponents.map((player, index) => {
      if (shovePrior && index === 0) return startingRange(deck, cards => huShoveWeight(shovePrior, cards));
      const action = preflopActions.get(player.id);
      const position = preflopPositions.get(player.id);
      const raiseLevel = preflopRaiseLevels.get(player.id);
      const reraiseCallRatio = preflopReraiseCalls.get(player.id);
      const exponent = board.length === 0 && opponents.length === 1
        ? preflopShoveExponent(gm.state.players, hero, player, call, blind, profiles[index]) : 1;
      const prior = cards => startingWeight(cards, action, position, profiles[index], raiseLevel, reraiseCallRatio) ** exponent;
      const informed = earlierPosteriorSignal(ranges, index);
      // Keep a substantial portion of the calculation budget for showdown samples.
      const prepare = informed && performance.now() < now + (until - now) * 0.30;
      posteriorProposals[index] = prepare;
      return prepare ? startingRange(deck, cards => prior(cards) * postflopWeight(ranges, riverReads, cards, index)) :
        action ? startingRange(deck, prior) : undefined;
    });
    // Stop when the effective sample count is adequate, not just the raw count.
    // Always respect the live turn deadline, even if only a few samples fit.
    while (samples < budget.max && performance.now() < until) {
      if (samples >= budget.target && squaredWeight > 0 &&
          sumWeight * sumWeight / squaredWeight >= budget.target) break;
      const deal = dealStartingHands(deck, startingRanges);
      const { remaining, hands: opponentHands } = deal;
      const draw = () => remaining.splice(Math.floor(Math.random() * remaining.length), 1)[0];
      const runout = board.slice();
      while (runout.length < 5) runout.push(draw());
      const own = standardDeck ? scoreSeven([...hole, ...runout]) :
        evaluator.evaluatePlayerHand(hole.map(c => ({ ...c })), runout.map(c => ({ ...c })));
      let ties = 1;
      let lost = false;
      const comparisons = [];
      let weight = deal.weight;
      for (const [index, opponentHand] of opponentHands.entries()) {
        if (!posteriorProposals[index]) weight *= postflopWeight(ranges, riverReads, opponentHand, index);
        const other = standardDeck ? scoreSeven([...opponentHand, ...runout]) :
          evaluator.evaluatePlayerHand(opponentHand, runout.map(c => ({ ...c })));
        const result = standardDeck ? own - other : compare(own, other, evaluator);
        comparisons.push(result);
        if (result < 0) lost = true;
        if (result === 0) ties++;
      }
      const share = lost ? 0 : 1 / ties;
      if (wideRows) {
        const strength = board.length === 0 ? preflopResponseStrength : ranges.boardLikelihood;
        wideRows.push({ weight, share, strengths: opponentHands.map(strength),
          outcomes: comparisons.map(Math.sign) });
      }
      if (preflopGroups) {
        addEquityGroup(preflopGroups, preflopResponseStrength(opponentHands[0]), weight, share);
      }
      if (limpGroups) {
        addEquityGroup(limpGroups, preflopResponseStrength(opponentHands[0]), weight, share);
      }
      if (flopTurnGroups) {
        addEquityGroup(flopTurnGroups, ranges.boardLikelihood(opponentHands[0]), weight, share);
      }
      if (threePlayerGroups) {
        const strengths = opponentHands.map(board.length === 0 ? preflopResponseStrength : ranges.boardLikelihood);
        const key = strengths.join('/');
        const group = threePlayerGroups.get(key) || { strengths, sums: [0, 0], both: 0, weight: 0 };
        for (let index = 0; index < comparisons.length; index++) {
          group.sums[index] += weight * (comparisons[index] < 0 ? 0 : comparisons[index] === 0 ? 0.5 : 1);
        }
        group.both += weight * share;
        group.weight += weight;
        threePlayerGroups.set(key, group);
      }
      score += weight * share;
      squares += weight * weight * share * share;
      squareFirst += weight * weight * share;
      sumWeight += weight;
      squaredWeight += weight * weight;
      if (layers.length) {
        const won = callPlan ? modeledMultiwayPayout(callPlan, opponentHands.map(callerStrength), comparisons)
          : layerPayout(layers, comparisons);
        payout += weight * won;
        payoutSquares += weight * weight * won * won;
        payoutSquareFirst += weight * weight * won;
      }
      samples++;
    }
    if (!(sumWeight > 0) || !(squaredWeight > 0) || !Number.isFinite(sumWeight) || !Number.isFinite(squaredWeight)) {
      return { value: 0, error: 1, samples, effectiveSamples: 0, insufficientEvidence: true, ...multiwayNotes };
    }
    const value = score / sumWeight;
    const effectiveSamples = sumWeight * sumWeight / squaredWeight;
    const error = weightedRatioError(value, sumWeight, squaredWeight, squareFirst, squares, samples);
    const result = { value, error, samples, effectiveSamples, posteriorRanges: posteriorProposals.filter(Boolean).length, shortStackPrior: shovePrior?.depth, insufficientEvidence: effectiveSamples < MIN_EFFECTIVE_SAMPLES, ...multiwayNotes };
    if (wideRows) result.wideRows = wideRows;
    if (closedThreePlayerTurn) result.turnAllIn = true;
    if (preflopGroups) {
      result.preflopGroups = equityGroups(preflopGroups, sumWeight);
    }
    if (limpGroups) {
      result.limpGroups = equityGroups(limpGroups, sumWeight);
      result.limpResponse = limpResponseModel(opponents[0], reads);
    }
    if (flopTurnGroups) {
      result.flopTurnGroups = equityGroups(flopTurnGroups, sumWeight);
    }
    if (threePlayerGroups) {
      const key = board.length === 0 ? 'threePlayerPreflopGroups' : 'threePlayerFlopTurnGroups';
      result[key] = [...threePlayerGroups.values()].map(group => ({
        strengths: group.strengths, weight: group.weight / sumWeight,
        singleShares: group.sums.map(sum => sum / group.weight), bothShare: group.both / group.weight,
      }));
    }
    if (layers.length) {
      result.callPayout = payout / sumWeight;
      result.callError = weightedRatioError(result.callPayout, sumWeight, squaredWeight, payoutSquareFirst, payoutSquares, samples);
    }
    return result;
  }
  // A response model is an estimate, not a solved opponent strategy.
  // Shrink uncertain gains; require progressively stronger evidence for large wagers.
  function robustWager(values, baseline, size, pot, error = 0) {
    if (!values.length || values.length !== baseline.length || !(pot > 0) || !(size > 0)) return -Infinity;
    const gains = values.map((v, i) => v - baseline[i]);
    if (!gains.every(Number.isFinite)) return -Infinity;
    const mean = weightedResponseValue(gains);
    const worst = Math.min(...gains);
    const fraction = size / pot;
    const uncertainty = Math.max(0, Number.isFinite(error) ? error : pot);
    // Uncertain conditional equity becomes increasingly consequential as exposure grows.
    const modelCost = pot * (0.009 + 0.013 * fraction + 0.027 * Math.max(0, fraction - 0.80) ** 1.35);
    return 0.78 * mean + 0.22 * worst - modelCost - uncertainty * (0.50 + 0.75 * fraction);
  }
  function riverMix(stack, sizes, pot, min, max) {
    if (max > 0.40 * stack) return undefined;
    const primary = new Set(sizes);
    for (const fraction of [0.50, 0.70, 0.80, 0.95]) {
      const size = Math.round(pot * fraction);
      if (size >= min && size <= max) sizes.add(size);
    }
    return primary;
  }
  function minimizeRaiseRegret(matrix) {
    const peaks = matrix[0].map((_, k) => Math.max(...matrix.map(row => row[k])));
    const losses = matrix.map(row => row.map((v, k) => peaks[k] - v));
    let best = {left:0, right:0, share:0, loss:Math.max(...losses[0])};
    for (let i = 0; i < losses.length; i++) {
      for (let j = i + 1; j < losses.length; j++) {
        const a = losses[i], slope = losses[j].map((v,k) => v - a[k]);
        const test = share => {
          if (!(share > 0 && share <= 1)) return;
          const loss = Math.max(...a.map((v,k) => v + slope[k] * share));
          if (loss < best.loss) best = {left:i, right:j, share, loss};
        };
        test(1);
        for (let k = 0; k < a.length; k++) for (let m = 0; m < k; m++) {
          test((a[m] - a[k]) / (slope[k] - slope[m]));
        }
      }
    }
    return {...best, reduction:Math.max(...losses[0]) - best.loss};
  }
  function solveRaiseSizes(primary, base, pot, roll, {length, opponents, room = Infinity}) {
    const count = base.values?.length;
    if (![3,5].includes(count) || !opponents?.length) return base;
    const prior = base.sizing || [{increment:base.size, probability:1}];
    const rows = prior.map(s => primary.find(o => o.size === s.increment));
    if (!rows.every(o => o?.values?.length === count && !o.protection && o.worstGain > 0 && o.values.every(Number.isFinite))) return base;
    const reference = base.values.map((_,k) => rows.reduce((s,o,i) => s + o.values[k] * prior[i].probability, 0));
    const best = rows[0], mean = weightedResponseValue(reference);
    const pool = primary.filter(o => !o.protection && o.worstGain > 0 && o.size <= pot &&
      (o.size <= best.size || o.size <= 0.4 * room) &&
      (count !== 3 || o.values.every((v,k) => v > reference[k] + 0.001 * pot)) &&
      Math.abs(o.size - best.size) <= 0.3 * pot && o.score >= best.score - Math.min(0.012 * pot, 0.1 * best.score) &&
      o.values?.length === count && o.values.every(Number.isFinite) &&
      (length === 0 || o.support >= 0.8 * best.support) && o.ev > mean + 0.0005 * pot &&
      o.values.every((v,k) => v - reference[k] >= -Math.min(0.012 * pot, 3 * (o.ev - mean))));
    if (!pool.length) return base;
    const reads = loadReads(raiseMemoryKey);
    const memory = pool.map(o => responseTilt(reads, opponents, raiseSpot(length, opponents.length, o.size / pot), count));
    const deltas = pool.map(o => o.values.map((v,k) => v - reference[k]));
    const solve = field => {
      const matrix = [reference.map(() => 0)];
      for (const [i,delta] of deltas.entries()) {
        const center = weightedResponseValue(delta.map((v,k) => v * (1 + memory[i][field] * (2*k/(count-1) - 1))));
        matrix.push(delta.map(v => (v + center) / 2));
      }
      return minimizeRaiseRegret(matrix);
    };
    let plan = solve('tilt');
    if (memory.some(m => m.samples)) {
      const previous = solve('legacy');
      const gains = [0, ...deltas.map(weightedResponseValue)];
      const gain = p => p.reduction > 0.0005 * pot ? gains[p.left] * (1 - p.share) + gains[p.right] * p.share : 0;
      if (gain(plan) < gain(previous)) plan = previous;
    }
    if (!(plan.reduction > 0.0005 * pot)) return base;
    const weights = new Map();
    const add = (size, amount) => {
      if (amount > 0) weights.set(size, (weights.get(size) || 0) + amount);
    };
    const scale = prior.length > 1 ? 0.5 : 1;
    for (const s of prior) add(s.increment, s.probability * (1 - scale));
    for (const [index,p] of [[plan.left, 1 - plan.share], [plan.right, plan.share]]) {
      if (index) add(pool[index-1].size, p * scale);
      else for (const s of prior) add(s.increment, p * scale * s.probability);
    }
    const sizing = Array.from(weights, ([increment,probability]) => ({increment,probability}));
    let remaining = roll;
    const selected = sizing.find(s => (remaining -= s.probability) < 0) || sizing[sizing.length-1];
    return {...primary.find(o => o.size === selected.increment), mixedSizes:sizing.length, sizing,
      raiseSolver:{profiles:count, reduction:plan.reduction * scale, samples:Math.max(...memory.map(m => m.samples))}};
  }
  function refineRaiseGrid(sizes, pot, gap) {
    const grid = new Set(sizes);
    const levels = [...grid].sort((a,b) => a-b);
    for (let i = 1; i < levels.length; i++) {
      if (levels[i] <= pot && levels[i] - levels[i-1] >= gap * pot) {
        sizes.add(Math.round((levels[i-1] + levels[i]) / 2));
      }
    }
    return grid;
  }
  function selectWager(options, pot, roll = 0.5, mix, callers, context) {
    const base = initialWager(context?.grid ? options.filter(o => context.grid.has(o.size)) : options, pot, roll, mix, callers);
    if (!context || !base || options.length < 2) return base;
    return solveRaiseSizes(options.filter(o => Number.isFinite(o.score) && o.score > 0 && (!mix || mix.has(o.size))),
      base, pot, roll, context);
  }
  function initialWager(options, pot, roll, mix, callers) {
    const valid = options.filter(o => Number.isFinite(o.score) && o.score > 0)
      .sort((a, b) => b.score - a.score || a.size - b.size);
    if (!valid.length) return undefined;
    const primary = mix ? valid.filter(o => mix.has(o.size)) : valid;
    if (!primary.length) return undefined;
    const best = primary[0];
    const eligible = o => mix && o.size > 0 && o.size <= pot &&
      !o.protection && o.support > 0 && o.worstGain > 0 && Number.isFinite(o.ev) && o.values?.length;
    if (eligible(best)) {
      const allowance = Math.min(0.006 * pot, 0.06 * best.score);
      const pool = [best];
      for (const alt of valid) {
        if (best.score - alt.score > allowance) break;
        if (alt === best || !eligible(alt) || alt.ev < best.ev || alt.support < 0.8 * best.support ||
            alt.values.length !== best.values.length || !alt.values.every((v, i) => v >= best.values[i] - 0.03 * pot) ||
            Math.abs(alt.size - best.size) > 0.15 * pot || pool.some(o => Math.abs(o.size - alt.size) < 0.05 * pot)) continue;
        pool.push(alt);
        if (pool.length === 3) break;
      }
      if (pool.length > 1) {
        let primaryShare = 0.65;
        if (callers && best.size >= 0.5 * pot && pool.slice(1).every(o =>
            o.size > best.size && o.score >= best.score - 0.004 * pot)) {
          const reads = loadReads(postflopReadsKey);
          let frequent = 0;
          for (const p of callers) {
            const calls = reads[riverDefenseKey(p.authUserId, 0.30)]?.macauCalls;
            if (Array.isArray(calls) && calls.length === 24 && calls.every(v => v === 0 || v === 1) &&
                calls.filter(Boolean).length >= 14 && calls.slice(-8).filter(Boolean).length >= 4) frequent++;
          }
          if (frequent * 3 >= callers.length * 2) primaryShare = 0.50;
        }
        const index = roll <= primaryShare ? 0 : Math.min(pool.length - 1,
          1 + Math.floor((roll - primaryShare) * (pool.length - 1) / (1 - primaryShare)));
        return { ...pool[index], mixedSizes: pool.length, sizing: pool.map((o, i) => ({
          increment: o.size, probability: i ? (1 - primaryShare) / (pool.length - 1) : primaryShare,
        })) };
      }
    }
    const tied = primary.filter(o => best.score - o.score <= 1e-10 * Math.max(1, pot));
    const index = Math.min(tied.length - 1, Math.floor(roll * tied.length));
    return { ...(tied[index] ?? best), mixedSizes: tied.length,
      sizing: tied.length > 1 ? tied.map(o => ({ increment: o.size, probability: 1 / tied.length })) : undefined };
  }
  // Compare against checking/calling with the same hidden hands. On branches
  // where everybody folds, give both actions the same payoff. This isolates
  // the benefit from play after a call or reraise, including rake and ties.
  function continuationGain(values, scenarios) {
    const gains = values.map((value, i) => value - scenarios[i].reference);
    if (!gains.length || !gains.every(Number.isFinite)) return -Infinity;
    return 0.8 * weightedResponseValue(gains) + 0.2 * Math.min(...gains);
  }
  function stackCommitment(pot, stack) {
    return stack >= 0.75 * pot ? stack - Math.max(1, Math.ceil(0.12 * pot)) : Infinity;
  }
  function riverResponseProfiles(result) {
    const rates = result.bluffRates || { low: 0.10, center: 0.25, high: 0.40 };
    return [
      { bluffs: rates.low, adjustment: 0.15, valueRaise: 0.18, bluffRaise: 0.005, checkSize: 0.50, checkValue: 0.48, checkBluff: 0.05 },
      { bluffs: (rates.low+rates.center)/2, adjustment: 0.06, valueRaise: 0.25, bluffRaise: 0.01, checkSize: 0.60, checkValue: 0.55, checkBluff: 0.09 },
      { bluffs: rates.center, adjustment: 0, valueRaise: 0.35, bluffRaise: 0.018, checkSize: 0.70, checkValue: 0.62, checkBluff: 0.13 },
      { bluffs: (rates.center+rates.high)/2, adjustment: -0.08, valueRaise: 0.42, bluffRaise: 0.03, checkSize: 0.85, checkValue: 0.68, checkBluff: 0.18 },
      { bluffs: rates.high, adjustment: -0.18, valueRaise: 0.48, bluffRaise: 0.05, checkSize: 1.0, checkValue: 0.72, checkBluff: 0.24 },
    ];
  }
  function weightedResponseValue(values) {
    if (!values.length || !values.every(Number.isFinite)) return -Infinity;
    const weights = values.length === 5 ? [1, 2, 3, 2, 1] : values.length === 3 ? [1,2,1] : values.map(() => 1);
    return values.reduce((sum,v,i) => sum + v * weights[i], 0) / weights.reduce((a,b) => a+b,0);
  }
  function consistentResponseValues(scenarios) {
    if (!scenarios.length) return [];
    const keys = [...new Set(scenarios.flatMap(s => Object.keys(s.gains)))];
    const accept = new Set(keys.filter(key => {
      const gains = scenarios.map(s => s.gains[key] ?? 0);
      const mean = weightedResponseValue(gains);
      return 0.80 * mean + 0.20 * Math.min(...gains) > 0;
    }));
    return scenarios.map(s => s.base + [...accept].reduce((sum,key) => sum + (s.gains[key] ?? 0), 0));
  }
  function checkBetProbability(strength, profile) {
    const strong = 1 / (1 + Math.exp((0.68 + 0.12 * profile.adjustment - strength) * 18));
    const weak = 1 / (1 + Math.exp((strength - 0.21) * 16));
    return Math.min(1, profile.checkValue * strong + profile.checkBluff * weak);
  }
  function checkPostflopValue(groups, profile, { bet, checkedPayout, calledPayout, canCall }, detail = false) {
    let checkBackShare = 0;
    let betMass = 0;
    let betShare = 0;
    for (const group of groups) {
      const betChance = checkBetProbability(group.responseStrength ?? group.strength, profile);
      const wagerWeight = group.weight * betChance;
      checkBackShare += (group.weight - wagerWeight) * group.share;
      betMass += wagerWeight;
      betShare += wagerWeight * group.share;
    }
    // Use a single response to the bet, based on the whole range that would make it.
    const callGain = betShare * calledPayout - betMass * bet;
    const base = checkBackShare * checkedPayout;
    return detail ? { base, gains: canCall ? { [bet]: callGain } : {} } : base + (canCall ? Math.max(0, callGain) : 0);
  }
  function checkThreePlayerValue(groups, profile, wager, detail = false) {
    const { order, bet, checkedPayout, calledPayouts, jointPayout, otherPrice } = wager;
    const threshold = 0.41 + 1.05 * otherPrice + profile.adjustment;
    const foldScale = wager.cardsToCome ? drawStreetFoldScale(otherPrice) : 1;
    const callGains = [0, 0];
    let value = 0;
    for (const group of groups) {
      let noBet = 1;
      for (const index of order) {
        const betChance = checkBetProbability(group.strengths[index], profile);
        const mass = group.weight * noBet * betChance;
        const otherCalls = 1 - (1 - continueProbability(group.strengths[1 - index], threshold)) * foldScale;
        callGains[index] += mass * (
          (1 - otherCalls) * group.singleShares[index] * calledPayouts[index] +
          otherCalls * group.bothShare * jointPayout - bet
        );
        noBet *= 1 - betChance;
      }
      value += group.weight * noBet * group.bothShare * checkedPayout;
    }
    // Choose a response after observing the bettor, using their whole modeled range.
    return detail ? { base: value, gains: Object.fromEntries(order.map(i => [i + ":" + bet, callGains[i]])) }
      : value + Math.max(0, callGains[0]) + Math.max(0, callGains[1]);
  }
  function checkSizeDistribution(pot, cap, blind, typical) {
    const weights = new Map();
    let total = 0;
    for (const fraction of [0.33, 0.50, 0.75, 1.00, 1.50]) {
      const bet = Math.min(cap, Math.max(1, blind || 0, Math.round(pot * fraction)));
      const weight = Math.exp(-0.5 * (Math.log(fraction / typical) / 0.50) ** 2);
      weights.set(bet, (weights.get(bet) || 0) + weight);
      total += weight;
    }
    return [...weights].map(([bet, weight]) => ({ bet, probability: weight / total }));
  }
  function aggregateCheckScenario(distribution, evaluate) {
    let base = 0;
    const gains = {};
    for (const { bet, probability } of distribution) {
      const scenario = evaluate(bet);
      base += probability * scenario.base;
      for (const [key, gain] of Object.entries(scenario.gains)) gains[key] = (gains[key] || 0) + probability * gain;
    }
    return { base, gains };
  }
  function clockwiseBetOrder(gm, player, opponents, remaining) {
    if (remaining.length < 2) return remaining;
    const seats = gm.game.getPlayerPositions?.();
    const from = seats?.indexOf(player.posType) ?? -1;
    const positions = [player.posType, ...remaining.map(index => opponents[index].posType)];
    if (from < 0 || new Set(positions).size !== positions.length || positions.some(seat => !seats.includes(seat))) return [];
    const ahead = index => (seats.indexOf(opponents[index].posType) - from + seats.length) % seats.length;
    return remaining.sort((a, b) => ahead(a) - ahead(b));
  }
  function remainingBetOrder(gm, player, opponents) {
    return clockwiseBetOrder(gm, player, opponents, opponents.flatMap((opponent, index) =>
      opponent.turnsMadeThisStage === 0 && !opponent.thisStageActionDone ? [index] : []));
  }
  function riverCheckValues(gm, player, opponent, pot, result, rake) {
    if (opponent?.turnsMadeThisStage !== 0 || opponent.thisStageActionDone) return undefined;
    const rules = gm.state.gameSettings;
    const raises = gm.state.tableData.totalRaisesDone || 0;
    const effective = Math.min(player.stack, opponent.stack);
    const cap = Math.min(effective, rules?.maxGlobalBet ?? Infinity);
    if (!(cap > 0) || !Number.isFinite(cap) || raises >= (rules?.maxGlobalRaisesPerStage ?? Infinity)) return undefined;
    const checkedPayout = netPot(pot, rake);
    return consistentResponseValues(riverResponseProfiles(result).map(profile =>
      aggregateCheckScenario(checkSizeDistribution(pot, cap, rules?.big_blind, profile.checkSize), bet =>
        checkPostflopValue(result.groups, profile, { bet, checkedPayout, calledPayout: netPot(pot + 2 * bet, rake), canCall: true }, true))));
  }
  function riverRaiseScenario(result, groups, profile, wager, detail = false) {
    const { pot, call, size, calledPot, reraise, canCallReraise, rake } = wager;
    const calledPayout = netPot(calledPot, rake);
    const price = size / calledPot;
    const overbet = size / Math.max(1, pot + call);
    // With no cards to come, an opponent closing the action can use a cheap
    // showdown. Price the call against the board-relative equity where available.
    // Facing a bet represents a different, already selected range.
    const opening = !result.facingBet && !call && result.blockerResponse;
    const threshold = (opening ? 0.12 : 0.38) + 1.05 * price +
      0.10 * Math.log(Math.max(1, overbet)) + profile.adjustment;
    let ev = 0;
    let reraiseMass = 0;
    let reraiseShare = 0;
    let reference = 0;
    const foldPayout = netPot(pot + call, rake) - call;
    for (const group of groups) {
      const weight = result.facingBet
        ? profile.bluffs * group.bluffWeight + (1 - profile.bluffs) * group.valueWeight : group.weight;
      const continues = 1 / (1 + Math.exp((threshold - (group.responseStrength ?? group.strength)) * 14));
      const valueRaise = reraise > 0 ? profile.valueRaise * group.strong : 0;
      const bluffRaise = reraise > 0 ? profile.bluffRaise * group.weak : 0;
      const folds = (1 - continues) * (1 - bluffRaise);
      const calls = continues * (1 - valueRaise);
      const raises = weight * ((1 - continues) * bluffRaise + continues * valueRaise);
      reference += weight * (folds * foldPayout + (1 - folds) * (group.share * (foldPayout + call) - call));
      ev += weight * (folds * foldPayout + calls * (group.share * calledPayout - call - size));
      reraiseMass += raises;
      reraiseShare += raises * group.share;
    }
    // Choose one call/fold response against the combined reraise range.
    const callGain = reraiseShare * netPot(calledPot + 2 * reraise, rake) - reraiseMass * reraise;
    const base = ev - reraiseMass * (call + size);
    const gains = canCallReraise && reraise > 0 ? { [reraise]: callGain } : {};
    return detail ? { base, gains, reference } : base + (canCallReraise ? Math.max(0, callGain) : 0);
  }
  function bestRiverRaise(result, pot, call, min, max,
    { roll, stack = Infinity, opponentStack = 0, maxReraise = Infinity, checkValues, rake, opponents } = {}) {
    if (max < min || max <= 0 || (result.minShare === 0.5 && result.maxShare === 0.5)) return undefined;
    const sizes = new Set([min]);
    // Evaluate a compact, interpretable sizing grid. An enormous stack is not
    // automatically a reasonable bet; include a jam only at plausible SPR.
    if (max <= 3 * (pot + call) || result.minShare >= 0.5) sizes.add(max);
    for (const fraction of [0.10, 0.15, 0.20, 0.25, 1 / 3, 0.40, 0.5, 0.60, 2 / 3, 0.75, 0.85, 1, 1.25, 1.5, 2, 2.5, 3]) {
      sizes.add(Math.max(min, Math.min(max, Math.round((pot + call) * fraction))));
    }
    const effective = opponentStack > 0 ? Math.min(stack, opponentStack) : stack;
    const mix = call ? (max <= 0.40 * effective ? sizes : undefined) : riverMix(effective, sizes, pot, min, max);
    const profiles = riverResponseProfiles(result);
    const groups = result.groups.map(group => ({ ...group,
      strong: 1 / (1 + Math.exp((0.88 - (group.responseStrength ?? group.strength)) * 24)),
      weak: 1 / (1 + Math.exp(((group.responseStrength ?? group.strength) - 0.22) * 18)),
    }));
    const equities = profiles.map(({bluffs}) => result.facingBet
      ? result.valueEquity + bluffs * (result.bluffEquity - result.valueEquity) : result.value);
    const passiveByProfile = checkValues ?? equities.map(equity => Math.max(0, equity * netPot(pot + call, rake) - call));
    const littleLeverage = result.historyStreets >= 2 && result.pricedCalls && effective <= 0.25 * (pot + call);
    const commit = stackCommitment(pot + call, stack);
    const profitable = [];
    for (const size of sizes) {
      // Do not rely on a fold when the caller has a cheap showdown or the bet risks most of the remaining stack.
      if ((littleLeverage || size >= 0.4 * effective) && result.value < 0.5) continue;
      const calledPot = pot + call + 2 * size;
      // Even a strong range has a bottom percentile. If time ran out before
      // absolute hand strengths were available, compare the bet against a call.
      if (!result.blockerResponse &&
          equities.some((equity, i) => equity * netPot(calledPot, rake) - call - size < passiveByProfile[i])) continue;
      const heroBehind = stack - size;
      const opponentBehind = opponentStack - size;
      const reraise = Math.max(0, Math.min(heroBehind, opponentBehind, maxReraise, Math.max(size, Math.round(calledPot * 0.60))));
      const canCallReraise = true; // The combined re-raise range determines call EV.
      const wager = { pot, call, size, calledPot, reraise, canCallReraise, rake };
      const scenarios = profiles.map(profile => riverRaiseScenario(result, groups, profile, wager, true));
      const values = consistentResponseValues(scenarios);
      const support = continuationGain(values, scenarios);
      if (!(support > 1e-8)) continue;
      const ev = weightedResponseValue(values);
      const gains = values.map((value, index) => value - passiveByProfile[index]);
      const worstGain = Math.min(...gains);
      const averageGain = weightedResponseValue(gains);
      const score = robustWager(values, passiveByProfile, size, pot + call);
      const overbet = size > pot + call;
      if (!(score > 0) || (result.facingBet && worstGain < 0) ||
          (overbet && worstGain < 0.025 * (pot + call))) continue;
      profitable.push({ size, ev, score, support, worstGain, averageGain, compared: sizes.size, values, reraiseModeled: reraise > 0 });
    }
    profitable.sort((a, b) => b.score - a.score || a.size - b.size);
    const smaller = profitable.find(option => option.size <= commit);
    const reference = smaller?.values ?? passiveByProfile;
    const candidates = profitable.filter(option => option.size <= commit ||
      option.values.every((value, index) => value > reference[index] + 0.025 * (pot + call)));
    return selectWager(candidates, pot + call, roll, mix, undefined, call ? {length:5, opponents} : undefined);
  }
  function coordinatedBoard(board) {
    const counts = {};
    const ranks = new Set();
    for (const card of board) {
      counts[card.suite] = (counts[card.suite] || 0) + 1;
      ranks.add(rankValue[card.value] || Number(card.value));
      if (card.value === 'A') ranks.add(1);
    }
    if (Object.values(counts).some(count => count >= (board.length === 3 ? 2 : 3))) return true;
    const sorted = [...ranks].sort((a, b) => a - b);
    return sorted.some((rank, index) => sorted[index + 2] - rank <= 4);
  }
  function raiseIncrement(gm, player, limits, pot, boardLength, opponents, board, roll) {
    const call = limits.min_bet;
    const blind = gm.state.gameSettings.big_blind;
    const previous = player.totalStageBetsMade ?? 0;
    const level = previous + call;
    const cover = Math.max(0, ...gm.state.players.filter(other => other !== player && other.playState === 'playing')
      .map(other => (other.totalStageBetsMade || 0) + (other.stack || 0) - level));
    const maximum = Math.min(limits.max_raise, player.stack - call, Math.max(limits.min_raise, cover));
    if (maximum < limits.min_raise) return undefined;
    const preflopOpen = boardLength === 0 && !gm.state.tableData.totalRaisesDone && call <= blind;
    let target;
    if (preflopOpen) target = 2.5 * blind - level;
    else if (boardLength === 0) {
      const raises = gm.state.tableData.totalRaisesDone || 0;
      const ip = gm.state.players.filter(p => p !== player && p.playState === 'playing')
        .every(p => hasPostflopPosition(gm, player, p));
      const multiplier = raises === 1 ? (ip ? 2.8 : 3.5) : (ip ? 2.2 : 2.5);
      target = level * (multiplier - 1) + Math.max(0, opponents - 1) * level * 0.30;
    } else {
      const base = boardLength === 0 ? 0.85 : coordinatedBoard(board) ? 0.70 : 0.45;
      const fraction = base + (opponents > 1 ? 0.15 : 0) + (boardLength > 0 && call > 0 ? 0.10 : 0);
      target = pot * fraction;
    }
    const step = Math.max(1, Math.round(blind / 10));
    return Math.min(maximum, Math.max(limits.min_raise, Math.round(target / step) * step));
  }
  function hasPostflopPosition(gm, player, opponent) {
    const dealer = gm.state.dealerSeatPos;
    if (!dealer || !player.posType || !opponent.posType) return false;
    if (player.posType === dealer) return true;
    if (opponent.posType === dealer) return false;
    const seats = gm.game.getPlayerPositions?.();
    const button = seats?.indexOf(dealer) ?? -1;
    if (button < 0 || !seats.includes(player.posType) || !seats.includes(opponent.posType)) return false;
    const clockwise = seat => (seats.indexOf(seat) - button + seats.length) % seats.length;
    return clockwise(player.posType) > clockwise(opponent.posType);
  }
  function equityRealization(boardLength, chipsBehind, pot, inPosition) {
    const pressure = Math.min(1, Math.max(0, chipsBehind) / Math.max(1, 3 * pot));
    const streetDiscount = boardLength === 0 ? 0.20 : boardLength === 3 ? 0.16 : 0.10;
    const discount = streetDiscount * (inPosition ? 0.55 : 1);
    return 1 - pressure * discount;
  }
  function effectiveStackAfterCall(player, opponent, call) {
    return Math.max(0, Math.min(player.stack - call, opponent.totalBetsMade + opponent.stack - player.totalBetsMade - call));
  }
  function preflopDefenseAdjustment(opponent, effective, matchedPot, size, blind) {
    const invested = opponent.totalStageBetsMade;
    if (!(invested > blind && matchedPot > 0 && effective >= size)) return 0;
    // A player who voluntarily paid a raise has less incentive to fold when
    // calling the next increment leaves little money to play postflop.
    const remainingSPR = (effective - size) / (matchedPot + 2 * size);
    const committed = invested / (invested + size);
    return (0.12 + 0.20 * committed) / (1 + remainingSPR);
  }
  function continueProbability(strength, threshold) {
    return 1 / (1 + Math.exp((threshold - strength) * 12));
  }
  // Shrink sparse histories toward a price-dependent prior. Estimate aggression
  // among continuations separately so folding less need not mean raising more.
  function drawResponseRead(read, cheap) {
    const band = cheap ? 'cheap' : 'large';
    const counts = ['fold', 'call', 'raise'].map(type => read?.[band + type] ?? 0);
    const [fold, call, raise] = counts.every(x => Number.isFinite(x) && x >= 0 && x <= 101) ? counts : [0, 0, 0];
    const prior = 16;
    const rate = (prior * (cheap ? 0.08 : 0.24) + fold) / (prior + fold + call + raise);
    return { foldScale: Math.min(1, rate / (cheap ? 0.4 : 0.6)),
      aggression: Math.max(0.5, Math.min(1.6, (prior + 10 * raise) / (prior + call + raise))) };
  }
  function drawReadsFor(opponents, boardLength) {
    const stored = loadReads(postflopReadsKey);
    return opponents.map(player => {
      const read = stored[readKey(player.authUserId, postflopStreets[boardLength - 3])];
      return [drawResponseRead(read, true), drawResponseRead(read, false)];
    });
  }
  function drawStreetFoldScale(price) {
    // Below a third-pot bet, drawing hands get better than 4:1 on a call.
    // Taper the modeled fold rate as seeing the next card becomes cheaper.
    return Math.min(1, 5 * price);
  }
  function flopTurnResponse(strength, threshold, aggression, canReraise, foldScale = 1) {
    const continues = continueProbability(strength, threshold);
    const strong = 1 / (1 + Math.exp((0.87 - strength) * 18));
    const reraise = canReraise ? continues * aggression * strong : 0;
    const fold = (1 - continues) * foldScale;
    return { fold, call: 1 - fold - reraise, reraise };
  }
  function equityIfCalled(groups, threshold) {
    let weight = 0;
    let wins = 0;
    for (const group of groups) {
      const chance = group.strengths
        ? group.strengths.reduce((product, strength) => product * continueProbability(strength, threshold), 1)
        : continueProbability(group.strength, threshold);
      const mass = group.weight * chance;
      weight += mass;
      wins += mass * (group.bothShare ?? group.share);
    }
    return weight > 0 ? wins / weight : 0;
  }
  function headsUpLimpValue(groups, read, pot, call, effective, blind, rake) {
    const extra = Math.min(effective, Math.max(blind, Math.round(read.size * blind)));
    const checkedPayout = netPot(pot, rake) * equityRealization(0, effective, pot, true);
    const raisedPot = pot + 2 * extra;
    const calledPayout = netPot(raisedPot, rake) * equityRealization(0, effective - extra, raisedPot, true);
    const scenarios = [-0.12, 0, 0.12].map(adjustment => {
      const target = Math.max(0.05, Math.min(0.95, read.rate + adjustment));
      let low = 0;
      let high = 1;
      for (let step = 0; step < 12; step++) {
        const threshold = (low + high) / 2;
        const rate = groups.reduce((sum, group) => sum + group.weight * continueProbability(group.strength, threshold), 0);
        if (rate > target) low = threshold;
        else high = threshold;
      }
      let checkedShare = 0;
      let raisedShare = 0;
      let raisedMass = 0;
      for (const group of groups) {
        const raises = group.weight * continueProbability(group.strength, (low + high) / 2);
        checkedShare += (group.weight - raises) * group.share;
        raisedShare += raises * group.share;
        raisedMass += raises;
      }
      return { base: checkedShare * checkedPayout - call, gains: extra > 0 ? { [extra]: raisedShare * calledPayout - raisedMass * extra } : {} };
    });
    return weightedResponseValue(consistentResponseValues(scenarios));
  }
  function headsUpRaiseValue(groups, profile, wager, detail = false) {
    const { foldPayout, calledPayout, reraisedPayout, size, call, price, raiseBack } = wager;
    const threshold = (wager.preflop ? 0.46 : 0.37) + 1.05 * price + profile.tightness - (wager.defense ?? 0);
    const foldScale = wager.preflop ? 1 : drawStreetFoldScale(price) * (wager.read?.foldScale ?? 1);
    const cost = call + size;
    let value = 0;
    let reraisedWeight = 0;
    let reraisedShare = 0;
    let reference = 0;
    for (const group of groups) {
      const response = flopTurnResponse(group.strength, threshold, profile.aggression * (wager.read?.aggression ?? 1), raiseBack > 0, foldScale);
      if (!wager.preflop) reference += group.weight * (response.fold * foldPayout +
        (1 - response.fold) * (group.share * wager.passivePayout - call));
      value += group.weight * (response.fold * foldPayout + response.call * (group.share * calledPayout - cost));
      const mass = group.weight * response.reraise;
      reraisedWeight += mass;
      reraisedShare += mass * group.share;
    }
    const gainFromCalling = reraisedShare * reraisedPayout - reraisedWeight * raiseBack;
    const base = value - reraisedWeight * cost;
    return detail ? { base, reference, gains: raiseBack > 0 ? { [raiseBack]: gainFromCalling } : {} } : base + Math.max(0, gainFromCalling);
  }
  function threePlayerRaiseValue(groups, profile, wager, detail = false) {
    const { foldPayout, singlePayouts, bothPayout, cost, price, reraises, preflopActions } = wager;
    const baseline = preflopActions ? 0.46 : wager.river ? 0.43 : 0.37;
    const cardsToCome = !preflopActions && !wager.river;
    const foldScale = cardsToCome ? drawStreetFoldScale(price) : 1;
    const thresholds = reraises.map((_, index) =>
      baseline + 1.05 * price + profile.tightness + (preflopActions?.[index] === 'call_raise' ? 0.045 : 0) -
      (wager.defense?.[index] ?? 0));
    const aggression = reraises.map((_, index) =>
      profile.aggression * (preflopActions?.[index] === 'call_raise' ? 0.65 : 1) *
        (wager.reads?.[index].aggression ?? 1));
    let ev = 0;
    let reference = 0;
    const callGains = [0, 0];
    for (const group of groups) {
      const responses = group.strengths.map((strength, index) =>
        flopTurnResponse(strength, thresholds[index], aggression[index], Boolean(reraises[index]),
          foldScale * (wager.reads?.[index].foldScale ?? 1)));
      const [a, b] = responses;
      const firstOnly = a.reraise * (b.fold + b.call);
      const secondOnly = b.reraise * (a.fold + a.call);
      const bothRaise = a.reraise * b.reraise;
      const reraised = firstOnly + secondOnly + bothRaise;
      if (!preflopActions) reference += group.weight * (a.fold * b.fold * foldPayout +
        (1 - a.fold * b.fold) * (group.bothShare * wager.passivePayout - wager.call));
      ev += group.weight * (a.fold * b.fold * foldPayout +
        a.call * b.fold * (group.singleShares[0] * singlePayouts[0] - cost) +
        a.fold * b.call * (group.singleShares[1] * singlePayouts[1] - cost) +
        a.call * b.call * (group.bothShare * bothPayout - cost) - reraised * cost);
      for (let index = 0; index < reraises.length; index++) {
        const reraise = reraises[index];
        const mass = group.weight * responses[index].reraise; // Other reraises excluded below by fold/call probabilities.
        if (!reraise || !mass) continue;
        const third = 1 - index;
        const { fold, call } = responses[third];
        const tougher = thresholds[third] + 0.07 + 1.05 * Math.max(0, reraise.thirdPrice - price);
        const continuing = flopTurnResponse(group.strengths[third], tougher, 0, false,
          cardsToCome ? drawStreetFoldScale(reraise.thirdPrice) : 1).call;
        const callsAgain = reraise.thirdAllIn ? call : call * Math.min(1, continuing / Math.max(1e-9, 1 - fold));
        const solo = group.singleShares[index];
        const joint = group.bothShare * reraise.jointPayout + solo * reraise.sidePayout;
        callGains[index] += mass * (fold * (solo * reraise.singlePayout - reraise.amount) +
          (call - callsAgain) * (solo * reraise.deadChipsPayout - reraise.amount) +
          callsAgain * (joint - reraise.amount));
      }
    }
    // Choose once per reraiser after averaging hidden hands and the third player's response.
    return detail ? { base: ev, reference, gains: Object.fromEntries(reraises.flatMap((r, i) => r ? [[i + ':' + r.amount, callGains[i]]] : [])) }
      : ev + Math.max(0, callGains[0]) + Math.max(0, callGains[1]);
  }
  function threePlayerReraises(matchedPot, size, rooms, raiseBackCap, positions, rake, realize) {
    const target = Math.max(size, Math.round(0.55 * (matchedPot + 3 * size)));
    return rooms.map((room, index) => {
      const amount = Math.min(room, raiseBackCap, target);
      if (!(amount > 0)) return undefined;
      const thirdExtra = Math.min(amount, rooms[1 - index]);
      const singlePot = matchedPot + 2 * (size + amount);
      const deadChipsPot = singlePot + size;
      const threePot = deadChipsPot + thirdExtra;
      const sidePot = 2 * (amount - thirdExtra);
      const adjustedPayout = netPot(threePot, rake) * realize(Math.max(...rooms) - amount, threePot);
      const sidePayout = adjustedPayout * sidePot / threePot;
      const behind = room - amount;
      return {
        amount, sidePayout, jointPayout: adjustedPayout - sidePayout,
        singlePayout: netPot(singlePot, rake) * realize(behind, singlePot, positions[index]),
        deadChipsPayout: netPot(deadChipsPot, rake) * realize(behind, deadChipsPot, positions[index]),
        thirdPrice: (size + thirdExtra) / threePot, thirdAllIn: thirdExtra === 0,
      };
    });
  }
  function turnRiverEquityRetention(result, effectiveBehind, heroBehind, pot) {
    if (!result.riverPressure || !(effectiveBehind > 0) || !(result.value > 0)) return 1;
    const projectedBet = Math.min(effectiveBehind, pot * result.riverPressure.potRatio);
    if (projectedBet < effectiveBehind && projectedBet <= 0.20 * heroBehind) return 1;
    const vulnerableShare = Math.max(0, result.value - result.protectedEquity) / result.value;
    return 1 - result.riverPressure.rate * vulnerableShare;
  }
  function chooseModeledBetting(gm, player, opponents, limits, result, boardLength, pot, rake, canRaise, odds, roll) {
    const call = limits.min_bet;
    const river = boardLength === 5;
    const preflop = boardLength === 0;
    const matchedPot = pot + call;
    const netMatched = netPot(matchedPot, rake);
    const effectiveByOpponent = opponents.map(opponent => effectiveStackAfterCall(player, opponent, call));
    const effective = Math.min(...effectiveByOpponent);
    const longestStack = Math.max(...effectiveByOpponent);
    const positions = opponents.map(opponent => hasPostflopPosition(gm, player, opponent));
    const inPosition = positions.every(Boolean);
    const realize = (behind, amount, hasPosition = inPosition) => {
      if (river) return 1;
      const ordinary = equityRealization(boardLength, behind, amount, hasPosition);
      if (boardLength !== 4 || opponents.length !== 1) return ordinary;
      const heroBehind = player.stack - call - (effective - behind);
      return ordinary * turnRiverEquityRetention(result, behind, heroBehind, amount);
    };
    const limpEV = preflop && result.limpGroups?.length && opponents.length === 1
      ? headsUpLimpValue(result.limpGroups, result.limpResponse, matchedPot, call, effective, gm.state.gameSettings.big_blind, rake) : undefined;
    const passiveEV = Number.isFinite(limpEV) ? limpEV : (river ? (result.callPayout ?? result.value * netMatched) :
      (result.callPayout ?? result.value * netMatched) * realize(longestStack, matchedPot)) - call;
    const error = (Number.isFinite(result.error) && result.error >= 0 ? result.error : 1) * netMatched;
    const callMargin = preflop ? 0.90 * error + 0.012 * matchedPot : 0.65 * error;
    const profitableCall = river ? passiveEV >= -1e-8 : passiveEV > callMargin;
    const type = call === 0 ? 'check' : profitableCall ? 'call' : 'fold';
    const threeWay = opponents.length === 2;
    const preflopRoles = preflop && threeWay ? opponents.map(opponent => preflopActions.get(opponent.id)) : undefined;
    const rules = gm.state.gameSettings;
    const raises = gm.state.tableData.totalRaisesDone || 0;
    const checkCap = Math.min(effective, rules?.maxGlobalBet ?? Infinity);
    const opponentCanBetAfterCheck = !preflop && !river && !threeWay && call === 0 &&
      opponents[0].turnsMadeThisStage === 0 && !opponents[0].thisStageActionDone &&
      checkCap > 0 && raises < (rules?.maxGlobalRaisesPerStage ?? Infinity);
    const checkOrder = !preflop && threeWay && call === 0 && checkCap > 0 &&
      raises < (rules?.maxGlobalRaisesPerStage ?? Infinity) ? remainingBetOrder(gm, player, opponents) : [];
    let checkValues = opponentCanBetAfterCheck ? consistentResponseValues(riverResponseProfiles(result).map(profile =>
      aggregateCheckScenario(checkSizeDistribution(matchedPot, checkCap, rules?.big_blind, profile.checkSize), bet => {
        const calledPot = matchedPot + 2 * bet;
        return checkPostflopValue(result.flopTurnGroups, profile, {
          bet, checkedPayout: netMatched * realize(effective, matchedPot),
          calledPayout: netPot(calledPot, rake) * realize(effective - bet, calledPot), canCall: true,
        }, true);
      }))) : undefined;
    if (checkOrder.length) {
      checkValues = consistentResponseValues(riverResponseProfiles(result).map(profile =>
        aggregateCheckScenario(checkSizeDistribution(matchedPot, checkCap, rules?.big_blind, profile.checkSize), bet => {
          const calledPot = matchedPot + 2 * bet;
          const jointPot = calledPot + bet;
          return checkThreePlayerValue(river ? result.threePlayerRiverGroups : result.threePlayerFlopTurnGroups, profile, {
            order: checkOrder, bet, cardsToCome: !river, checkedPayout: netMatched * realize(longestStack, matchedPot),
            calledPayouts: effectiveByOpponent.map((room, index) =>
              netPot(calledPot, rake) * realize(room - bet, calledPot, positions[index])),
            jointPayout: netPot(jointPot, rake) * realize(longestStack - bet, jointPot), otherPrice: bet / jointPot,
          }, true);
        })));
    }
    const passive = { type, data: {}, odds, callEV: passiveEV,
      preflopModel: preflop, flopTurnModel: !preflop && !river,
      flopTurnOpponents: opponents.length, threePlayerRiverModel: river,
      checkEV: checkValues && weightedResponseValue(checkValues) };
    if (!canRaise) return passive;
    const minimum = Math.max(1, Math.ceil(limits.min_raise));
    const legalMaximum = Math.floor(Math.min(limits.max_raise, effective));
    const maximum = Math.min(legalMaximum, Math.floor(Math.max(minimum, 2 * matchedPot)));
    if (maximum < minimum) return passive;
    const sizes = new Set([minimum, maximum]);
    const fractions = preflop ? [0.33, 0.50, 0.67, 0.75, 1, 1.25, 1.5, 2] :
      [0.10, 0.15, 0.20, 0.25, 1 / 3, 0.40, 0.50, 0.60, 2 / 3, 0.75, 0.85, 1, 1.25, 1.5, 2];
    for (const fraction of fractions) {
      sizes.add(Math.max(minimum, Math.min(maximum, Math.round(matchedPot * fraction))));
    }
    const mix = river && !call ? riverMix(effective, sizes, matchedPot, minimum, maximum) :
      river && maximum <= 0.40 * effective ? sizes : undefined;
    if (preflop && raises === 0) {
      sizes.clear();
      const blind = rules?.big_blind || 1;
      const invested = (player.totalStageBetsMade || 0) + call;
      const limpers = opponents.filter(p => p.thisStageActionDone === 'call').length;
      const open = openingTarget(positionOf(gm, player), limpers, blind);
      sizes.add(Math.max(minimum, Math.min(legalMaximum, open - invested)));
      if (effective <= 10 * blind) sizes.add(legalMaximum);
    } else if (preflop) {
      const level = Math.max(call + (player.totalStageBetsMade || 0), rules?.big_blind || 1);
      const multipliers = raises === 1 ? (inPosition ? [2.5, 2.8, 3.1] : [3, 3.5, 4]) :
        (inPosition ? [2, 2.2, 2.5] : [2.2, 2.5, 2.8]);
      for (const m of multipliers) sizes.add(Math.max(minimum, Math.min(legalMaximum, Math.round(level * (m - 1)))));
      if (effective <= 15 * (rules?.big_blind || 1)) sizes.add(legalMaximum);
    }
    const profiles = [
      { tightness: 0.14, aggression: 0.15 },
      { tightness: 0.06, aggression: 0.22 },
      { tightness: 0, aggression: 0.28 },
      { tightness: -0.08, aggression: 0.35 },
      { tightness: -0.16, aggression: 0.43 },
    ];
    const raiseBackCap = raises + 1 >= (rules?.maxGlobalRaisesPerStage ?? Infinity) ? 0 : rules?.maxGlobalBet ?? Infinity;
    const bestPassive = call > 0 ? Math.max(0, passiveEV) : passive.checkEV ?? passiveEV;
    const foldPayout = netMatched - call;
    const passivePayout = netMatched * realize(longestStack, matchedPot);
    const margin = Math.max(1, 0.75 * error);
    const commitment = stackCommitment(matchedPot, preflop ? effective : player.stack - call);
    const grid = call && !preflop && !river ? refineRaiseGrid(sizes, matchedPot, 0.095) : undefined;
    const commitmentEquity = Math.min(0.86, 0.57 + raises * 0.045 + (river ? 0.05 : 0));
    const lowerEquity = Math.max(0, result.value - 1.96 * error / Math.max(1, netMatched));
    const groups = threeWay
      ? (preflop ? result.threePlayerPreflopGroups : river ? result.threePlayerRiverGroups : result.threePlayerFlopTurnGroups)
      : (preflop ? result.preflopGroups : result.flopTurnGroups);
    const reads = !preflop && !river && !call && !raises ? drawReadsFor(opponents, boardLength) : undefined;
    const options = [];
    for (const size of sizes) {
      if (!preflop && size > commitment && lowerEquity < commitmentEquity) continue;
      const chipsAtRisk = call + size;
      if (river && chipsAtRisk >= 0.4 * player.stack && lowerEquity < 0.5) continue;
      const potSizedReraise = preflop && call > 0 && size >= 1.5 * matchedPot;
      const largeRaise = (potSizedReraise && chipsAtRisk >= 0.20 * player.stack) || size >= 0.85 * effective || chipsAtRisk >= 0.35 * player.stack ||
        (size >= 0.65 * matchedPot && chipsAtRisk >= 0.25 * player.stack);
      if (!river && largeRaise) {
        // A costly bluff can look profitable if the response model overestimates folds.
        const continuedPot = matchedPot + (opponents.length + 1) * size;
        const payout = netPot(continuedPot, rake) * realize(longestStack - size, continuedPot);
        const threshold = (preflop ? 0.46 : 0.37) + 1.05 * size / continuedPot;
        const equityAgainstCallers = Math.min(lowerEquity, equityIfCalled(groups, threshold) - 1.96 * result.error);
        if (equityAgainstCallers * payout + 1e-8 < chipsAtRisk) continue;
      }
      const calledPot = matchedPot + 2 * size;
      const behind = effective - size;
      const raiseBack = Math.min(behind, raiseBackCap, Math.max(size, Math.round(0.60 * calledPot)));
      const reraisedPot = calledPot + 2 * raiseBack;
      let scenarios;
      let reraiseModeled;
      const defense = preflop && raises > 0 ? opponents.map((opponent, i) =>
        preflopDefenseAdjustment(opponent, effectiveByOpponent[i], matchedPot, size, rules.big_blind)) : undefined;
      if (threeWay) {
        const bothPot = matchedPot + 3 * size;
        const chipRoom = effectiveByOpponent.map(stack => stack - size);
        const calledAfterFee = netPot(calledPot, rake);
        const reraises = threePlayerReraises(matchedPot, size, chipRoom, raiseBackCap, positions, rake, realize);
        const wager = { foldPayout, passivePayout, call, cost: call + size, price: size / (matchedPot + 2.5 * size), reraises, river,
          preflopActions: preflopRoles, defense,
          reads: reads?.map(pair => pair[size / (matchedPot + 2.5 * size) <= 0.2 ? 0 : 1]),
          singlePayouts: chipRoom.map((room, index) => calledAfterFee * realize(room, calledPot, positions[index])),
          bothPayout: netPot(bothPot, rake) * realize(longestStack - size, bothPot) };
        scenarios = profiles.map(profile => threePlayerRaiseValue(groups, profile, wager, true));
        reraiseModeled = reraises.some(Boolean);
      } else {
        const calledPayout = netPot(calledPot, rake) * realize(behind, calledPot);
        scenarios = profiles.map((profile, index) => {
          const amount = preflop && index === 0
            ? Math.min(behind, raiseBackCap, Math.max(size, calledPot)) : raiseBack;
          const potAfterReraise = preflop && index === 0 ? calledPot + 2 * amount : reraisedPot;
          return headsUpRaiseValue(groups, profile, { foldPayout, passivePayout, size, call, price: size / calledPot,
            raiseBack: amount, calledPayout, preflop, defense: defense?.[0],
            read: reads?.[0][size / calledPot <= 0.2 ? 0 : 1],
            reraisedPayout: netPot(potAfterReraise, rake) * realize(behind - amount, potAfterReraise) }, true);
        });
        reraiseModeled = raiseBack > 0;
      }
      const values = consistentResponseValues(scenarios);
      const support = preflop ? undefined : continuationGain(values, scenarios);
      const protection = !preflop && !(support > Math.max(1e-8, error * 0.5));
      if (protection && (river || size > 0.5 * matchedPot || size >= 0.25 * (player.stack - call))) continue;
      const ev = weightedResponseValue(values);
      const worstGain = Math.min(...values.map((value, index) => value - (checkValues?.[index] ?? bestPassive)));
      // A small flop or turn bet can protect a made hand. Require gains in
      // every response scenario when immediate folds drive the modeled benefit.
      if (protection && !(worstGain > margin)) continue;
      const baseline = checkValues ?? profiles.map(() => bestPassive);
      const score = robustWager(values, baseline, size, matchedPot, error);
      if (score > 0 && ev - bestPassive > margin &&
          worstGain >= (size > matchedPot ? 0.025 * matchedPot : preflop ? 0 : -margin)) {
        options.push({ size, ev, score, support, protection, worstGain, compared: sizes.size, reraiseModeled, values });
      }
    }
    options.sort((a, b) => b.score - a.score || a.size - b.size);
    const smaller = options.find(option => option.size <= commitment && (!grid || grid.has(option.size)));
    const candidates = options.filter(option => option.size <= commitment || option.values.every((value, index) =>
      value > (smaller?.values[index] ?? checkValues?.[index] ?? bestPassive) + margin));
    const best = selectWager(candidates, matchedPot, roll, mix, undefined,
      call && (!preflop || raises) ? {length:boardLength, opponents, grid, room:effective} : undefined);
    if (!best) return passive;
    const raise = best;
    return { ...passive, type: 'raise', data: { raiseAmount: call + raise.size }, raise };
  }
  function canModelWidePot(players, hero, opponents, call) {
    if (opponents.length < 3 || !hero || !(hero.stack > call)) return false;
    const level = hero.totalBetsMade + call;
    return Number.isFinite(level) && opponents.every(p => Number.isFinite(p.stack) && p.stack > 0 &&
      Math.abs(p.totalBetsMade - level) <= 1e-6) &&
      players.every(p => p === hero || (Number.isFinite(p.totalBetsMade) && p.totalBetsMade >= 0 && p.totalBetsMade <= level));
  }
  // Integrate all modeled response branches conditional on a sampled deal.
  // Start from folding to reraises. River call gains are evaluated by public branch below.
  function wideExpectedRow(row, responseFor, payouts, foldPayout, cost, mass, order) {
    const n = row.outcomes.length, stride = n + 1;
    mass.fill(0);
    mass[0] = 1;
    let maxTies = 0, maxCalls = 0;
    for (let j = 0; j < n; j++) {
      const seat = order?.[j] ?? j;
      const outcome = row.outcomes[seat];
      const response = responseFor(row.strengths[seat], seat);
      const tie = outcome === 0 ? 1 : 0;
      for (let k = maxCalls; k >= 0; k--) {
        const fold = response[2 * k], call = response[2 * k + 1];
        const base = k * stride;
        for (let t = 0; t <= Math.min(k, maxTies); t++) {
          const index = base + t;
          const p = mass[index];
          if (!p) continue;
          mass[index] = p * fold;
          if (outcome >= 0) mass[index + stride + tie] += p * call;
        }
      }
      if (outcome >= 0) maxCalls++;
      maxTies += tie;
    }
    let ev = -cost + mass[0] * (foldPayout + cost);
    for (let k = 1; k <= maxCalls; k++) {
      for (let t = 0; t <= Math.min(k, maxTies); t++) {
        ev += mass[k * stride + t] * payouts[k] / (t + 1);
      }
    }
    return ev;
  }
  function wideWagerScenario(rows, wager, profile, deadline = Infinity) {
    if (!rows.length || performance.now() >= deadline) return undefined;
    let sum = 0, sum2 = 0, gain = 0, gain2 = 0, gainFirst2 = 0, count = 0, total = 0, reference = 0;
    const { pot, call, size, rake, preflop, river, behind, inPosition, boardLength, canReraise } = wager;
    const baseline = preflop ? 0.46 : river ? 0.43 : 0.37;
    const realize = (stack, amount) => river ? 1 : equityRealization(boardLength, stack, amount, inPosition);
    const passivePayout = netPot(pot, rake) * realize(behind, pot);
    const foldPayout = netPot(pot, rake) - call;
    const n = rows[0].outcomes.length;
    const payouts = Array.from({length: n + 1}, (_, k) => {
      const totalPot = pot + (k + 1) * size;
      return netPot(totalPot, rake) * realize(behind - size, totalPot);
    });
    const mass = new Float64Array((n + 1) ** 2);
    const cache = wager.defense || wager.drawReads ? canReraise.map(() => new Map()) : [new Map(), new Map()];
    const riverBranches = wager.riverBranches?.map(branch => branch && ({
      ...branch, coldFolds: new Map(), mass: 0, mass2: 0, totalGain: 0, first2: 0, second2: 0,
    }));
    const prices = Array.from({length: n}, (_, k) => size / (pot + (2 + (wager.order ? k : 0)) * size));
    const thresholds = prices.map(price => baseline + 1.05 * price + profile.tightness);
    const foldScales = prices.map(price => preflop || river ? 1 : drawStreetFoldScale(price));
    const responseFor = (strength, seat) => {
      const raises = canReraise[seat] ? 1 : 0, table = cache[wager.defense || wager.drawReads ? seat : raises];
      let response = table.get(strength);
      if (!response) {
        response = new Float64Array(2 * n);
        for (let k = 0; k < n; k++) {
          const read = wager.drawReads?.[seat][prices[k] <= 0.2 ? 0 : 1];
          const r = flopTurnResponse(strength, thresholds[k] - (wager.defense?.[seat] ?? 0),
            profile.aggression * (read?.aggression ?? 1), Boolean(raises), foldScales[k] * (read?.foldScale ?? 1));
          response[2 * k] = r.fold;
          response[2 * k + 1] = r.call;
        }
        table.set(strength, response);
      }
      return response;
    };
    for (let i = 0; i < rows.length; i++) {
      // Never compare wager candidates using a partial posterior sample.
      if ((i & 63) === 0 && performance.now() >= deadline) return undefined;
      const row = rows[i];
      if (!(row.weight > 0)) continue;
      const ev = wideExpectedRow(row, responseFor, payouts, foldPayout, call + size, mass, wager.order);
      if (riverBranches) {
        let earlierFolds = 1;
        for (let j = 0; j < n; j++) {
          const seat = wager.order[j];
          const response = responseFor(row.strengths[seat], seat);
          const branch = riverBranches[j];
          if (branch) {
            let chance = earlierFolds * Math.max(0, 1 - response[0] - response[1]);
            for (let later = j + 1; later < n; later++) {
              const strength = row.strengths[wager.order[later]];
              let fold = branch.coldFolds.get(strength);
              if (fold === undefined) {
                fold = 1 - continueProbability(strength, baseline + 1.05 * branch.coldPrice + profile.tightness);
                branch.coldFolds.set(strength, fold);
              }
              chance *= fold;
            }
            const weight = row.weight * chance;
            const share = row.outcomes[seat] > 0 ? 1 : row.outcomes[seat] === 0 ? 0.5 : 0;
            const weightedGain = weight * (share * branch.payout - branch.extra);
            branch.mass += weight;
            branch.mass2 += weight * weight;
            branch.totalGain += weightedGain;
            branch.first2 += row.weight * weightedGain;
            branch.second2 += weightedGain * weightedGain;
          }
          earlierFolds *= response[0];
        }
      }
      const passive = row.share * passivePayout - call;
      // mass[0] is the probability of no calls and no raises for this row.
      if (!preflop) reference += row.weight * (mass[0] * foldPayout + (1 - mass[0]) * passive);
      const d = ev - passive;
      sum += row.weight; sum2 += row.weight * row.weight;
      total += row.weight * ev; gain += row.weight * d;
      gain2 += row.weight * row.weight * d * d; gainFirst2 += row.weight * row.weight * d; count++;
    }
    if (performance.now() >= deadline || !(sum > 0 && sum2 > 0)) return undefined;
    const ess = sum * sum / sum2, mean = gain / sum;
    const calls = riverBranches?.map(branch => {
      if (!branch || !(branch.mass2 > 0)) return 0;
      const profitableEvenOnTie = wager.unbeatable && branch.payout / 2 > branch.extra;
      if (!profitableEvenOnTie && branch.mass ** 2 / branch.mass2 < MIN_EFFECTIVE_SAMPLES) return 0;
      const gain = branch.totalGain / sum;
      const error = weightedRatioError(gain, sum, sum2, branch.first2, branch.second2, count);
      return gain - 1.96 * error;
    });
    return { ev: total / sum, gain: mean, ess, calls, reference: reference / sum,
      error: weightedRatioError(mean, sum, sum2, gainFirst2, gain2, count) };
  }
  function isolatedRiverReraises(order, rooms, opponentStacks, canReraise, pot, size, cap, rake) {
    if (!order || !canReraise.some(Boolean)) return undefined;
    const target = Math.max(size, Math.round(0.60 * (pot + 2 * size)));
    return order.map((seat, j) => {
      if (!canReraise[seat]) return undefined;
      const legalCap = Math.min(cap, opponentStacks[seat] - size);
      const extra = Math.min(target, legalCap, rooms[seat] - size);
      if (!(extra > 0) || extra < Math.min(size, legalCap)) return undefined;
      const raiseTo = size + extra;
      // A short cold caller needs a side-pot model. Leave that branch at its fold baseline.
      if (order.slice(j + 1).some(other => rooms[other] < raiseTo)) return undefined;
      return { extra, payout: netPot(pot + 2 * raiseTo, rake), coldPrice: raiseTo / (pot + size + 2 * raiseTo) };
    });
  }
  function riverContinuationValues(scenarios) {
    const values = scenarios.map(scenario => scenario.ev);
    let accepted = 0;
    for (let j = 0; j < (scenarios[0].calls?.length ?? 0); j++) {
      // Pick one response per identifiable raiser across all range assumptions.
      if (!scenarios.every(scenario => scenario.calls[j] > 0)) continue;
      for (let i = 0; i < values.length; i++) values[i] += scenarios[i].calls[j];
      accepted++;
    }
    return { values, accepted };
  }
  function chooseWideBet(gm, hero, opponents, limits, result, boardLength, pot, rake, odds, roll, deadline = Infinity) {
    if (!result.wideRows?.length || !canModelWidePot(gm.state.players, hero, opponents, limits.min_bet)) return undefined;
    const call = limits.min_bet, preflop = boardLength === 0, river = boardLength === 5;
    const matched = pot + call;
    const effective = opponents.map(p => effectiveStackAfterCall(hero, p, call));
    const behind = Math.max(...effective);
    const inPosition = opponents.every(p => hasPostflopPosition(gm, hero, p));
    const payout = netPot(matched, rake) * (river ? 1 : equityRealization(boardLength, behind, matched, inPosition));
    const callEV = result.value * payout - call;
    const error = result.error * payout;
    const passive = { type: call === 0 ? 'check' : callEV > 0.85 * error ? 'call' : 'fold', data: {}, odds, callEV };
    if (river) Object.assign(passive, riverCallAssessment(result, call, netPot(matched, rake)));
    if (!(limits.min_raise > 0 && gm.game.canPlayerRaise(hero))) return passive;
    const min = Math.ceil(limits.min_raise), max = Math.floor(Math.min(limits.max_raise, ...effective));
    if (max < min) return passive;
    const valueRiver = river && !call;
    const sizes = new Set(valueRiver ? [max] : [min]);
    const fractions = valueRiver ? [0.6, 0.4, 0.85, 0.25] :
      preflop ? [0.5, 0.75, 1, 1.5] : [0.25, 0.4, 0.6, 0.85, 1.0];
    for (const fraction of fractions) {
      sizes.add(Math.max(min, Math.min(max, Math.round(matched * fraction))));
    }
    if (valueRiver) sizes.add(min);
    const mix = valueRiver ? riverMix(Math.min(...effective), sizes, matched, min, max) :
      river && max <= 0.40 * Math.min(...effective) ? sizes : undefined;
    const profiles = [{tightness: 0.12, aggression: 0.36}, {tightness: 0, aggression: 0.26},
      {tightness: -0.12, aggression: 0.18}];
    const rules = gm.state.gameSettings;
    const raises = gm.state.tableData.totalRaisesDone || 0;
    if (preflop && !raises) {
      const blind = rules.big_blind;
      const limpers = opponents.filter(p => p.thisStageActionDone === 'call').length;
      const open = openingTarget(positionOf(gm, hero), limpers, blind);
      sizes.clear();
      sizes.add(Math.max(min, Math.min(max, open - hero.totalStageBetsMade - call)));
      if (behind <= 10 * blind) sizes.add(max);
    }
    const drawReads = !preflop && !river && !call && !raises ? drawReadsFor(opponents, boardLength) : undefined;
    const grid = call && (!preflop || raises) ? refineRaiseGrid(sizes, matched, 0.12) : undefined;
    const full = result.wideRows;
    const busyRaise = call > 0 && opponents.length >= 5 && full.length > 16384;
    const rows = busyRaise || (valueRiver && opponents.length >= 4 && full.length > 4096)
      ? Array.from({length: 4096}, (_, i) => full[Math.floor((i + 0.5) * full.length / 4096)]) : full;
    const seats = clockwiseBetOrder(gm, hero, opponents, opponents.map((_, index) => index));
    const order = seats.length ? seats : undefined;
    const options = [];
    let evaluated = 0;
    const end = Math.min(deadline, performance.now() + thinkingBudget(opponents.length, deadline).wagerMs);
    for (const size of sizes) {
      if (performance.now() >= end) break;
      if (grid && !grid.has(size) && !options.length) break;
      // Do not model unequal side-pot raises or stack-committing speculative wagers.
      if (size > 1.5 * matched && size !== min) continue;
      if (size >= 0.4 * (hero.stack - call) && result.value - 1.96 * result.error < 0.5) continue;
      const canReraise = effective.map(room => room > size && raises + 1 < (rules.maxGlobalRaisesPerStage ?? Infinity));
      const wager = {pot: matched, call, size, rake, preflop, river, behind, inPosition, boardLength, canReraise, order, drawReads,
        unbeatable: result.riverUnbeatable === true};
      if (preflop && raises > 0) wager.defense = opponents.map((opponent, i) =>
        preflopDefenseAdjustment(opponent, effective[i], matched, size, rules.big_blind));
      if (river) wager.riverBranches = isolatedRiverReraises(order, effective, opponents.map(p => p.stack),
        canReraise, matched, size, rules.maxGlobalBet ?? Infinity, rake);
      const scenarios = [];
      for (const profile of profiles) {
        const scenario = wideWagerScenario(rows, wager, profile, end);
        if (!scenario) break;
        if (rows !== full) {
          scenario.reference += callEV + scenario.gain - scenario.ev;
          scenario.ev = callEV + scenario.gain;
        }
        scenarios.push(scenario);
      }
      if (scenarios.length !== profiles.length) break;
      evaluated++;
      if (scenarios.some(v => v.ess < MIN_EFFECTIVE_SAMPLES)) continue;
      const base = Math.max(0, callEV);
      const { values, accepted } = riverContinuationValues(scenarios);
      const penalty = Math.max(...scenarios.map(v => v.error));
      const support = preflop ? undefined : continuationGain(values, scenarios);
      const protection = !preflop && !(support > Math.max(1e-8, penalty * 0.5));
      if (protection && (river || size > 0.5 * matched || size >= 0.25 * (hero.stack - call) ||
          Math.min(...values) <= base + penalty)) continue;
      const score = robustWager(values, profiles.map(() => base), size, matched, penalty);
      if (score > 0 && Math.min(...values) > base - 0.5 * penalty) {
        options.push({size, ev: weightedResponseValue(values), score, support, protection, worstGain: Math.min(...values) - base, compared: sizes.size,
          reraiseModeled: canReraise.some(Boolean), riverCallBranches: accepted, values});
      }
    }
    for (const option of options) option.compared = evaluated;
    const callers = valueRiver && mix && gm.state.players.length === 9 && gm.state.gameSettings.big_blind === 20000 &&
      !gm.state.tournamentId && opponents.length >= 3 && opponents.every(p => p.thisStageActionDone === 'check') &&
      new Set(opponents.map(p => p.authUserId).filter(validId)).size === opponents.length ? opponents : undefined;
    const best = selectWager(options, matched, roll, mix, callers,
      grid ? {length:boardLength, opponents, grid, room:Math.min(...effective)} : undefined);
    return best ? {...passive, type: 'raise', data: {raiseAmount: call + best.size}, raise: best, wideModel: true} : passive;
  }
  // This is a call-only sensitivity model. Keep the response model used to
  // select value raises intact. A polarized wager's break-even bluff fraction
  // is a reference point, not an observation of how often this player bluffs.
  function riverCallModel(result, opponent, call, gross, observed, heroStack) {
    const base = result.bluffRates;
    if (!base || !opponent || !(call > 0 && gross > call) || base.spot !== 'heads-up' ||
        !(observed?.ratio > 0) || !Number.isFinite(result.valueEquity + result.bluffEquity)) return result;
    const id = opponent.authUserId;
    const betTurn = Boolean(streetBets[1].get(id)?.lastBet);
    const betFlop = Boolean(streetBets[0].get(id)?.lastBet);
    // Ignore any uncallable excess. Do not promote a large wager to a bluff
    // without player evidence. Repeated betting modestly favors value.
    const reference = call / gross;
    const ceiling = base.samples && base.center > 0.25 ? 0.035 : 0;
    const capped = heroStack === call || opponent.stack === 0;
    const sizeShift = Math.max(-0.06, Math.min(ceiling, 0.5 * (reference - 0.25)));
    // Discount overlapping pressure signals only with corroborating showdowns.
    const overlap = heroStack === call && opponent.stack > 0 && sizeShift < 0 &&
      base.samples >= 12 && base.center > 0.25 ? 0.5 : 1;
    const lineShift = betTurn ? (betFlop ? -0.035 : -0.02) * overlap : 0;
    const stats = loadReads(postflopReadsKey)[readKey(id, 'river')];
    let tendency = 0, opportunities = 0;
    // Older records lack opportunity counts. An unseen river is not a check.
    if (stats?.opportunities >= 12 && stats.leads >= 0 && stats.leads <= stats.opportunities) {
      opportunities = Math.round(stats.opportunities);
      const rate = (8 + stats.leads) / (20 + stats.opportunities);
      // Frequency alone cannot distinguish thin value from bluffs. Only
      // reinforce a matching showdown read, or discount a very rare lead.
      const direction = base.center - 0.25;
      if (base.samples && direction * (rate - 0.40) > 0) {
        tendency = Math.sign(direction) * Math.min(0.025, Math.abs(direction) / 3, Math.abs(rate - 0.40) / 5);
      } else if (!base.samples && rate < 0.25) tendency = -0.015;
    }
    // Direct, size-specific showdown information has priority over proxies.
    const influence = 24 / (24 + base.samples);
    const shift = Math.max(-0.10, Math.min(0.08, sizeShift + lineShift + tendency)) * influence;
    const center = Math.min(0.65, Math.max(0.10, base.center + shift));
    const rates = { ...base, center, low: Math.max(0.03, base.low + center - base.center),
      high: Math.min(0.80, base.high + center - base.center), opportunities, betTurn, betFlop };
    // A small lead can also be a thin value bet. Extend the value
    // range continuously below a three-quarter-pot bet. Split the cutoff
    // group by mass so equal hands always receive the same treatment.
    let valueEquity = result.valueEquity;
    const width = 1 / 3 + Math.max(0, 0.30 - reference) * 0.50;
    if (width > 1 / 3 && result.groups?.length) {
      let left = width, share = 0;
      for (let i = result.groups.length - 1; i >= 0 && left > 0; i--) {
        const group = result.groups[i];
        const used = Math.min(left, group.weight);
        share += used * group.share;
        left -= used;
      }
      if (left < 1e-8) valueEquity = share / width;
    }
    const mix = rate => valueEquity + (result.bluffEquity - valueEquity) * rate;
    return { ...result, valueEquity, value: mix(center), tight: mix(rates.low), loose: mix(rates.high), bluffRates: rates,
      riverLead: true, stackCappedRiver: capped };
  }
  function riverCallAssessment(result, call, showdownPot) {
    const odds = call / Math.max(1, showdownPot);
    const expectedPayout = result.callPayout ?? result.value * showdownPot;
    const uncertainty = result.callError ?? (result.error ?? 0) * showdownPot;
    const callEV = expectedPayout - call;
    const rangeLow = Number.isFinite(result.tight) && Number.isFinite(result.loose)
      ? Math.min(result.tight, result.loose) * showdownPot - call : undefined;
    const rangeHigh = Number.isFinite(result.tight) && Number.isFinite(result.loose)
      ? Math.max(result.tight, result.loose) * showdownPot - call : undefined;
    // Exact card enumeration removes sampling noise, not opponent-model error.
    const margin = 0.85 * Math.max(0, uncertainty);
    const lower = Number.isFinite(result.minPayout) ? result.minPayout - call :
      Number.isFinite(result.minShare) && !Number.isFinite(result.callPayout) ? result.minShare * showdownPot - call : undefined;
    const upper = Number.isFinite(result.maxPayout) ? result.maxPayout - call :
      Number.isFinite(result.maxShare) && !Number.isFinite(result.callPayout) ? result.maxShare * showdownPot - call : undefined;
    const modelEV = Number.isFinite(rangeLow) && Number.isFinite(rangeHigh)
      ? 0.80 * callEV + 0.20 * rangeLow : callEV;
    const profitable = !result.insufficientEvidence && (Number.isFinite(lower) && lower >= 0 ||
      !(Number.isFinite(upper) && upper < 0) && Number.isFinite(modelEV) &&
      Number.isFinite(margin) && modelEV >= margin - 1e-8);
    return { type: call === 0 ? 'check' : profitable ? 'call' : 'fold', data: {},
      odds, callEV, riverEVValidated: profitable && call > 0, rangeLow, rangeHigh,
      modeledAllInCall: false };
  }
  function choose(gm, player, limits, result, boardLength, opponents, board = [], roll, deadline = Infinity) {
    const estimate = result.value;
    const call = limits.min_bet;
    const cap = player.totalBetsMade + call;
    const eligiblePot = gm.state.players.reduce((sum, p) => sum + Math.min(p.totalBetsMade, cap), 0);
    const rake = tableRake(gm);
    const showdownPot = netPot(eligiblePot + call, rake);
    const odds = call / Math.max(1, showdownPot);
    const activeOpponents = gm.state.players.filter(p => p !== player && p.playState === 'playing');
    const riverPassive = boardLength === 5 ? riverCallAssessment(result, call, showdownPot) : undefined;
    const wide = chooseWideBet(gm, player, activeOpponents, limits, result, boardLength, eligiblePot, rake, odds, roll, deadline);
    if (wide) return wide;
    const grossPot = eligiblePot + call;
    const raises = gm.state.tableData.totalRaisesDone || 0;
    if (boardLength === 0 && result.limpGroups?.length && !result.preflopGroups?.length && activeOpponents.length === 1) {
      const behind = effectiveStackAfterCall(player, activeOpponents[0], call);
      const limpEV = headsUpLimpValue(result.limpGroups, result.limpResponse, grossPot, call, behind, gm.state.gameSettings.big_blind, rake);
      return { type: limpEV > result.error * showdownPot ? 'call' : 'fold', data: {}, odds,
        callEV: limpEV, limpModel: true };
    }
    let callEV = (result.callPayout ?? estimate * showdownPot) - call;
    // A preflop call facing a raise may have to win its equity with more chips at risk.
    if (boardLength === 0 && call > 0 && raises > 0 && activeOpponents.length) {
      const behind = Math.max(...activeOpponents.map(opponent => effectiveStackAfterCall(player, opponent, call)));
      if (Number.isFinite(behind)) {
        if (behind === 0) {
          const margin = 0.75 * (result.callError ?? result.error * showdownPot);
          const minimum = Number.isFinite(result.minPayout) ? result.minPayout :
            Number.isFinite(result.minShare) && !Number.isFinite(result.callPayout) ? result.minShare * showdownPot : undefined;
          const maximum = Number.isFinite(result.maxPayout) ? result.maxPayout :
            Number.isFinite(result.maxShare) && !Number.isFinite(result.callPayout) ? result.maxShare * showdownPot : undefined;
          const profitable = Number.isFinite(minimum) && minimum >= call ||
            !(Number.isFinite(maximum) && maximum < call) && Number.isFinite(callEV) && callEV >= margin - 1e-8;
          return { type: profitable ? 'call' : 'fold', data: {}, odds, callEV };
        }
        const inPosition = activeOpponents.every(opponent => hasPostflopPosition(gm, player, opponent));
        callEV = (callEV + call) * equityRealization(0, behind, grossPot, inPosition) - call;
      }
    }
    if (result.flopAllIn || result.turnAllIn) {
      const margin = result.turnAllIn && result.samples ? 0.50 * (result.callError ?? result.error * showdownPot) : 0;
      const low = Number.isFinite(result.minPayout) ? result.minPayout - call :
        Number.isFinite(result.minShare) && !Number.isFinite(result.callPayout) ? result.minShare * showdownPot - call : undefined;
      const high = Number.isFinite(result.maxPayout) ? result.maxPayout - call :
        Number.isFinite(result.maxShare) && !Number.isFinite(result.callPayout) ? result.maxShare * showdownPot - call : undefined;
      const accept = Number.isFinite(low) && low >= 0 || !(Number.isFinite(high) && high < 0) && callEV + 1e-8 >= margin;
      return { type: call === 0 ? 'check' : accept ? 'call' : 'fold', data: {}, odds, callEV };
    }
    // Non-nut value bets and bluffs require an explicit response model. Do not
    // apply an unconditional equity-threshold raise to an unmodeled river.
    const riverCanRaise = Boolean(result.groups?.length || result.threePlayerRiverGroups?.length ||
      (result.riverUnbeatable === true && result.riverCanWin === true));
    const canRaise = (boardLength !== 5 || riverCanRaise) &&
      limits.min_raise > 0 && limits.max_raise >= limits.min_raise && gm.game.canPlayerRaise(player) &&
      activeOpponents.some(p => p.stack > 0);
    const headsUpGroups = boardLength === 0 ? result.preflopGroups : result.flopTurnGroups;
    const headsUpModel = activeOpponents.length === 1 && headsUpGroups?.length &&
      Number.isFinite(activeOpponents[0].totalBetsMade);
    const threePlayerModel = (result.threePlayerPreflopGroups?.length || result.threePlayerFlopTurnGroups?.length ||
        result.threePlayerRiverGroups?.length) &&
      canModelMatchedThreePlayerPot(gm.state.players, player, activeOpponents, call);
    if (headsUpModel || threePlayerModel) {
      const modeled = chooseModeledBetting(gm, player, activeOpponents, limits, result, boardLength, eligiblePot, rake, canRaise, odds, roll);
      return riverPassive && modeled.type !== 'raise' ? { ...modeled, ...riverPassive } : modeled;
    }
    if (boardLength === 3 && opponents === 1 && call > 0 && (activeOpponents[0]?.stack === 0 || player.stack <= call)) {
      const margin = 0.75 * result.error * showdownPot;
      return { type: callEV > margin ? 'call' : 'fold', data: {}, odds, callEV };
    }
    if (result.groups) {
      const opponent = activeOpponents[0];
      const checkValues = call === 0 ? riverCheckValues(gm, player, opponent, eligiblePot, result, rake) : undefined;
      const checkEV = checkValues ? weightedResponseValue(checkValues) : undefined;
      if (canRaise && Number.isFinite(opponent?.stack)) {
        const minimum = Math.max(1, Math.ceil(limits.min_raise));
        const maximum = Math.floor(Math.min(limits.max_raise, opponent.stack, player.stack - call));
        const rules = gm.state.gameSettings;
        const raises = gm.state.tableData.totalRaisesDone || 0;
        const maxReraise = raises + 1 >= (rules?.maxGlobalRaisesPerStage ?? Infinity) ? 0 : rules?.maxGlobalBet ?? Infinity;
        const raise = bestRiverRaise(result, eligiblePot, call, minimum, maximum,
          { roll, stack: player.stack - call, opponentStack: opponent.stack, maxReraise, checkValues, rake, opponents:activeOpponents });
        if (raise) {
          return { type: 'raise', data: { raiseAmount: call + raise.size }, odds, callEV, raise, checkEV };
        }
      }
      return { ...riverPassive, checkEV };
    }
    if (riverPassive) {
      if (canRaise && call === 0 && result.riverUnbeatable && result.riverCanWin && result.riverCanTie === false &&
          player.totalStageBetsMade === 0 && activeOpponents.some(p => p.stack === 0) &&
          activeOpponents.every(p => p.totalStageBetsMade === 0 && (p.stack === 0
            ? p.totalBetsMade > 0 && p.totalBetsMade <= player.totalBetsMade
            : p.stack > 0 && p.totalBetsMade === player.totalBetsMade && p.thisStageActionDone === 'check'))) {
        const size = Math.floor(Math.min(limits.max_raise, player.stack, Math.max(...activeOpponents.map(p => p.stack)),
          Math.max(limits.min_raise, 0.6 * grossPot)));
        if (size >= limits.min_raise) {
          return { ...riverPassive, type: 'raise', data: { raiseAmount: size }, sidePotValue: true };
        }
      }
      if (canRaise && result.riverUnbeatable && result.riverCanWin && estimate >= 0.80 &&
          activeOpponents.every(p => p.stack > 0)) {
        const extra = Math.floor(Math.min(limits.max_raise, player.stack - call,
          Math.max(...activeOpponents.map(p => effectiveStackAfterCall(player, p, call))),
          Math.max(limits.min_raise, grossPot * 0.45)));
        if (extra >= limits.min_raise && extra <= grossPot * 0.75) {
          return { ...riverPassive, type: 'raise', data: { raiseAmount: call + extra }, nutValueFallback: true };
        }
      }
      return riverPassive;
    }
    if (boardLength > 0 && boardLength < 5 && call > 0 && activeOpponents.length) {
      const behind = Math.max(...activeOpponents.map(opponent => effectiveStackAfterCall(player, opponent, call)));
      const inPosition = activeOpponents.every(opponent => hasPostflopPosition(gm, player, opponent));
      if (Number.isFinite(behind) && behind > 0) callEV = (callEV + call) * equityRealization(boardLength, behind, grossPot, inPosition) - call;
    }
    const uncertainty = result.callError ?? (result.error ?? 1) * showdownPot;
    const margin = 0.90 * uncertainty + (boardLength === 0 ? 0.015 : 0.008) * grossPot;
    if (call > 0 && callEV + 1e-8 < margin) return { type: 'fold', data: {}, odds, callEV };
    const threshold = Math.min(0.88, Math.max(0.58, 1 / (opponents + 1) + 0.22) + raises * 0.05);
    if (canRaise && estimate > threshold) {
      let amount = raiseIncrement(gm, player, limits, grossPot, boardLength, opponents, board, roll ?? 0.5);
      const commit = stackCommitment(grossPot, player.stack - call);
      const lowerEquity = estimate - 1.96 * result.error;
      if (boardLength > 0 && amount > commit && lowerEquity < Math.min(0.96, threshold + 0.12)) {
        amount = Math.floor(commit);
      }
      if (boardLength > 0 && amount > grossPot && lowerEquity < 0.85) amount = undefined;
      if (Number.isFinite(amount) && amount >= limits.min_raise) {
        return { type: 'raise', data: { raiseAmount: call + amount }, odds, callEV };
      }
    }
    return { type: call > 0 ? 'call' : 'check', data: {}, odds, callEV };
  }
  function callFoldProof(low, high, epsilon) {
    if (low > epsilon) return ' · call beats fold for every possible range';
    if (high < -epsilon) return ' · fold beats call for every possible range';
    if (low >= -epsilon && high <= epsilon) {
      return ' · call and fold tie for every possible range';
    }
    if (low >= -epsilon) return ' · call never worse than fold across possible ranges';
    if (high <= epsilon) return ' · fold never worse than call across possible ranges';
    return '';
  }
  function riverCallEvidence(result, odds, call) {
    if (Number.isFinite(result.minPayout) && Number.isFinite(call)) {
      const proof = callFoldProof(result.minPayout - call, result.maxPayout - call, 1e-8);
      return proof || (result.turnAllIn ? '' : ' · call depends on opponent ranges');
    }
    if (result.combinations === undefined && !result.flopAllIn && !result.turnAllIn) return '';
    const epsilon = 1e-10;
    const proof = callFoldProof(result.minShare - odds, result.maxShare - odds, epsilon);
    if (proof) return proof;
    if (result.tight === undefined) return ' · call depends on opponent range';

    const low = Math.min(result.tight, result.loose);
    const high = Math.max(result.tight, result.loose);
    const percent = probability => (100 * probability).toFixed(1) + '%';
    const rates = result.bluffRates;
    let detail = ' · ' + (low < odds && high >= odds ? 'bluff-sensitive' :
      'same call/fold at ' + percent(rates.low) + '–' + percent(rates.high) + ' bluffs');
    detail += ' (' + percent(low) + '–' + percent(high) + ' equity)';
    const gain = result.bluffEquity - result.valueEquity;
    if (gain > epsilon) {
      const threshold = (odds - result.valueEquity) / gain;
      if (threshold >= 0 && threshold <= 1) detail += ' · needs ' + percent(threshold) + ' bluffs in model';
    }
    return detail;
  }
  function turnClock(gm) {
    const clock = gm.playerTurn.getTurnStartData?.();
    if (!Number.isFinite(clock?.turnTimeElapsedMS) || clock.turnTimeElapsedMS < 0 ||
        !Number.isFinite(clock.turnTimeDurationMS) || clock.turnTimeDurationMS <= 0) return undefined;
    return { elapsed: clock.turnTimeElapsedMS, remaining: clock.turnTimeDurationMS - clock.turnTimeElapsedMS };
  }
  function moveDelay(turn, now, clock, deadline, pot, blind, opponents) {
    const target = (pot >= 40 * blind ? 3600 : opponents > 1 ? 2900 : 2300) + 2900 * turn.paceRoll;
    const elapsed = Math.max(now - turn.seenAt, clock?.elapsed ?? 0);
    return Math.max(0, Math.min(target - elapsed, deadline - now, (clock?.remaining ?? Infinity) - sendReserveMS));
  }
  function decisionState(gm, limits) {
    const player = gm.playerTurn.player;
    return JSON.stringify([
      limits.min_bet, limits.max_bet, limits.min_raise, limits.max_raise,
      limits.min_raise > 0 && gm.game.canPlayerRaise(player),
      gm.state.tableData.totalRaisesDone, gm.state.dealerSeatPos, gm.state.smallBlindSeatPos,
      gm.state.bigBlindSeatPos, gm.state.gameSettings?.big_blind,
      gm.state.tournamentId, gm.state.settings?.rake_percent, gm.state.settings?.rake_cap_in_bb,
      player.cards, gm.data?.cardStacks?.community_stack?.cards,
      gm.state.players.map(p => [p.id, p.posType, p.playState, p.stack, p.totalBetsMade, p.totalStageBetsMade, p.thisStageActionDone]),
    ]);
  }
  function protectRiverSubmission(gm, limits, decision) {
    // submitPendingMove validates the full decision snapshot, currency, turn,
    // stack, call amount and raise limits again before transmitting the action.
    // Do not replace a valid positive-EV action with a stack-fraction veto.
    return decision;
  }
  function closeOpeningCall(gm, player, opponents, hole, price, result, decision) {
    // Allow a small implied-odds adjustment for pairs or suited hands only.
    const [a, b] = hole;
    if (decision.type !== 'fold' || gm.state.tableData.totalRaisesDone !== 1 ||
        (a.value !== b.value && a.suite !== b.suite) ||
        player.totalStageBetsMade + price > 3 * gm.state.gameSettings.big_blind ||
        !(price > 0 && price <= 0.15 * player.stack) || !Number.isFinite(decision.callEV) ||
        !(result.value > 0.8 / (opponents.length + 1)) || !opponents.every(p => p.stack > 0)) return false;
    const opener = opponents.find(p => p.thisStageActionDone === 'raise');
    if (!opener || opener.totalStageBetsMade !== player.totalStageBetsMade + price) return false;
    const matched = gm.state.players.reduce((sum, p) => sum + p.totalBetsMade, price);
    if (!(matched > 0 && decision.callEV >= -0.05 * matched)) return false;
    const profile = preflopProfile(opener, loadReads(preflopReadsKey));
    return !profile || profile.raises >= 0.13;
  }
  // Narrow the candidate sizes before comparing EV. If no raise fits, each
  // model still prices its own check, call or fold, including side pots.
  function valueBetLimits(gm, player, hole, board, opponents, limits, result, opening) {
    if (!(limits.min_raise > 0)) return limits;
    const call = limits.min_bet;
    const blind = gm.state.gameSettings.big_blind;
    let ceiling = limits.max_raise;
    if (!board.length) {
      const raises = gm.state.tableData.totalRaisesDone || 0;
      if (!raises) {
        if (opening?.type !== 'raise') ceiling = 0;
        else if (opening.preflop !== 'short-stack open') {
          const limpers = opponents.filter(p => p.thisStageActionDone === 'call').length;
          ceiling = blind * (3.5 + limpers) - player.totalStageBetsMade - call;
        }
      } else {
        const [high, low] = hole.map(c => rankValue[c.value] || Number(c.value)).sort((a, b) => b - a);
        const suited = hole[0].suite === hole[1].suite;
        const strong = high === low && high >= (raises === 1 ? 10 : 12) ||
          high === 14 && (low === 13 || (raises === 1 && suited && low === 12));
        if (!strong) ceiling = 0;
        else {
          const level = player.totalStageBetsMade + call;
          const callers = opponents.filter(p => p.thisStageActionDone === 'call' && p.totalStageBetsMade === level).length;
          ceiling = level * ((raises === 1 ? 3 : 1.5) + callers);
        }
      }
    } else {
      const lower = result.value - 1.5 * (result.error ?? 0);
      const floor = board.length === 5 ? (call ? 0.62 : 0.55) : (call ? 0.55 : 0.45);
      const paired = hole[0].value === hole[1].value || hole.some(c => board.some(b => b.value === c.value));
      const made = paired || ['straight', 'flush', 'full_house', 'straight_flush'].includes(
        gm.handsEvaluator.evaluatePlayerHand(hole, board).winType);
      if (!made || !(lower >= Math.max(floor, 1 / (opponents.length + 1)))) ceiling = 0;
      else {
        const cap = player.totalBetsMade + call;
        const matched = gm.state.players.reduce((sum, p) => sum + Math.min(p.totalBetsMade, cap), call);
        ceiling = matched * (lower < 0.60 ? 0.5 : lower < 0.75 ? 0.75 : 1);
        if (lower < 0.65) ceiling = Math.min(ceiling, (player.stack - call) * 0.4);
      }
    }
    const max_raise = Math.max(0, Math.min(limits.max_raise, Math.floor(ceiling)));
    if (max_raise >= limits.max_raise) return limits;
    return { ...limits, max_raise };
  }
  function reviewLateCall(result, decision, call, river) {
    if (decision.type !== 'call' || !(result.priceRatio > 0 && call > 0)) return decision;
    // The model already prices future betting, rake and side pots. Only
    // require an extra edge for uncertainty about the bettor's range.
    const proven = result.minPayout >= call || (result.callPayout === undefined &&
      Number.isFinite(decision.odds) && result.minShare >= decision.odds);
    if (proven || result.riverUnbeatable) return decision;
    const read = river ? result.bluffRates?.samples >= 12 || result.confirmedLead : result.frequentTurnBettor;
    // The heads-up lead already has a range haircut in riverCallAssessment.
    // Keep a smaller price reserve on these calls without doubling the haircut.
    const modeledLead = result.riverLead && (read ? result.bluffRates.center >= 0.25 : result.priceRatio <= 1);
    const margin = call * (modeledLead ? (read ? 2 : 4) : read ? 4 : river ? 7 : 12) / 100;
    const low = decision.rangeLow;
    const stressedEV = !river && result.value > 0 && Number.isFinite(result.turnStress)
      ? (decision.callEV + call) * Math.min(1, result.turnStress / result.value) - call : decision.callEV;
    const weight = modeledLead ? 0.20 : 0.25;
    const cautious = Number.isFinite(low) ? (1 - weight) * decision.callEV + weight * low : stressedEV;
    const decline = !(cautious >= margin);
    const bigCall = { margin, cautious, decline };
    if (!decline) return { ...decision, bigCall };
    return { ...decision, type: 'fold', data: {}, riverEVValidated: false, bigCall };
  }
  const riverPolicy = [
    [
      [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,7,532,1],
      [0,1,1,1,2,2,2,3,3,4,4,4,7,7,8,9,13,14,14,17,28,32,56,82,165,150,263,266,726,986,996,999],
      [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,1,1,1,1,1,2,2,7,657,991,998],
      [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,622,993]
    ],
    [
      [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,4,448,2],
      [0,1,1,1,1,1,2,2,2,3,3,3,5,5,6,7,10,10,11,12,19,20,22,42,111,81,206,181,532,984,996,999],
      [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,1,1,1,1,1,1,1,3,251,987,998],
      [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,81,990]
    ],
    [
      [1,1,1,1,1,1,2,1,1,1,1,1,2,1,1,1,2,1,1,1,2,1,1,1,1,1,1,1,1,3,14,457],
      [0,1,1,1,1,1,2,2,2,3,3,3,4,4,5,6,8,9,10,13,16,17,21,26,39,99,122,158,325,953,970,996],
      [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,1,1,1,1,1,1,2,18,731,995],
      [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,7,979]
    ],
    [
      [2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,1,1,1,2,4,539],
      [0,0,1,1,1,1,2,2,2,2,2,3,4,4,5,6,7,8,9,11,13,14,17,19,25,37,36,53,136,896,931,995],
      [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,1,1,1,1,1,9,193,994],
      [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,965]
    ]
  ];
  function solveRiver(pot, call, opponents, rake, stop) {
    const bins = 48, rounds = 120, states = 1 + opponents * (opponents + 1) / 2;
    const length = states * bins, strategy = new Float64Array(length), average = new Float64Array(length);
    const active = new Float64Array(length), passive = new Float64Array(length);
    const lower = new Float64Array(length), mass = new Float64Array(states);
    const reach = new Float64Array(states), beaten = new Float64Array(states);
    const future = new Float64Array(opponents + 1), payout = new Float64Array(opponents + 1);
    const check = netPot(pot, rake) / call;
    payout[0] = 1 + check;
    for (let k = 1; k <= opponents; k++) payout[k] = netPot(pot + call * (1 + k), rake) / call;
    const node = (seat, callers) => 1 + seat * (seat - 1) / 2 + callers;
    function update(i, gain) {
      active[i] = Math.max(0, active[i] + (1 - strategy[i]) * gain);
      passive[i] = Math.max(0, passive[i] - strategy[i] * gain);
    }
    let total = 0;
    for (let round = 1; round <= rounds; round++) {
      if (performance.now() >= stop) return;
      const weight = Math.max(0, round - 24);
      total += weight;
      for (let s = 0; s < states; s++) {
        let sum = 0;
        for (let i = s * bins; i < (s + 1) * bins; i++) {
          const r = active[i] + passive[i], p = r > 0 ? active[i] / r : 0.5;
          strategy[i] = p;
          average[i] += weight * p;
          lower[i] = (sum + 0.5 * p) / bins;
          sum += p;
        }
        mass[s] = sum / bins;
      }
      for (let q = 0; q < bins; q++) {
        reach.fill(0);
        beaten.fill(0);
        reach[1] = mass[0];
        beaten[1] = lower[q];
        for (let seat = 1; seat < opponents; seat++) {
          for (let k = 0; k < seat; k++) {
            const s = node(seat, k), next = s + seat;
            reach[next] += reach[s] * (1 - mass[s]);
            reach[next + 1] += reach[s] * mass[s];
            beaten[next] += beaten[s] * (1 - mass[s]);
            beaten[next + 1] += beaten[s] * lower[s * bins + q];
          }
        }
        future.set(payout);
        for (let seat = opponents; seat >= 1; seat--) {
          for (let k = 0; k < seat; k++) {
            const s = node(seat, k), i = s * bins + q;
            update(i, beaten[s] * future[k + 1] - reach[s]);
            future[k] = (1 - mass[s]) * future[k] + lower[i] * future[k + 1];
          }
        }
        update(q, future[0] - 1 - check * ((q + 0.5) / bins) ** opponents);
      }
    }
    for (let i = 0; i < length; i++) average[i] /= total;
    return (seat, callers, rank) => average[(seat ? node(seat, callers) : 0) * bins + Math.min(bins - 1, Math.floor(rank * bins))];
  }
  function populationRiver(legal, call, gross, paid, rake, read, stop, leadWeight = 0.10, fieldWeight = 0, opponents = 8, loose = false, callerShift = 0, firstShift = 0, policy) {
    const initial = gross - (2 + paid) * call;
    const ratio = call / initial;
    if (!(ratio >= 0.5 && ratio <= 2)) return;
    const size = ratio * 18, levels = [10, 16, 23, 30];
    let lo = 0;
    while (lo < 2 && size > levels[lo + 1]) lo++;
    const mix = Math.min(1, Math.max(0, (size - levels[lo]) / (levels[lo + 1] - levels[lo])));
    const curves = riverPolicy[lo].map((row, k) =>
      row.map((x, i) => ((1 - mix) * x + mix * riverPolicy[lo + 1][k][i]) / 1000));
    const exposure = read?.shown || 0, nonweak = read?.total || 0;
    const estimatedBluff = ((read?.changed ? 3.84 : 2.4) + exposure - nonweak) / (12 + exposure);
    const bluff = loose ? (read ? Math.max(0.20, estimatedBluff) : 0.32) : estimatedBluff;
    const strong = loose && !read ? 0.36 : ((read?.changed ? 3.6 : 6.5) + (read?.strong || 0)) / (10 + nonweak);
    const count = legal.length, used = new Uint8Array(47);
    const scores = new Int8Array(count), left = new Uint8Array(count), right = new Uint8Array(count);
    const lead = new Float64Array(count), field = new Float64Array(count);
    const first = firstShift ? new Float64Array(count) : undefined;
    const future = Array.from({ length: opponents - 1 - paid }, () => new Float64Array(count));
    const learned = Array.from({ length: paid + 1 }, () => new Float64Array(count));
    const bands = new Float64Array(3);
    for (let i = 0; i < count; i++) {
      const p = legal[i], q = p.rank, bin = Math.min(31, Math.floor(q * 32));
      scores[i] = p.cmp;
      left[i] = p.i;
      right[i] = p.j;
      const band = q <= 1 / 3 ? 0 : q < 0.85 ? 1 : 2;
      lead[i] = band === 1 ? 1 / (1 + Math.exp(35 * ((loose || read?.changed ? 0.58 : 0.67) - q))) : 1;
      bands[band] += lead[i];
      field[i] = 0.015 + 0.985 / (1 + Math.exp(38 * ((loose ? 0.59 : 0.72) + callerShift - q)));
      if (first) first[i] = 0.015 + 0.985 / (1 + Math.exp(38 * (0.59 + firstShift - q)));
      for (let k = 0; k <= paid; k++) learned[k][i] = policy ? policy(k, k - 1, q, p.width) : curves[Math.min(k, 3)][bin];
      for (let k = 0; k < future.length; k++) {
        const pot = gross + k * call;
        const line = (loose ? 0.72 : 0.81) + 0.40 * (call / (pot + call) - 0.20);
        const base = 0.025 + 0.975 / (1 + Math.exp(40 * (line - q)));
        future[k][i] = policy ? base : (1 - fieldWeight) * base + fieldWeight * curves[Math.min(3, paid + 2 + k)][bin];
      }
    }
    const weights = [bluff, (1 - bluff) * (1 - strong), (1 - bluff) * strong];
    for (let i = 0; i < count; i++) {
      const q = legal[i].rank, b = q <= 1 / 3 ? 0 : q < 0.85 ? 1 : 2;
      lead[i] *= weights[b] / bands[b];
    }
    for (let k = 0; k <= paid; k++) {
      const policyWeight = k ? fieldWeight : leadWeight;
      const row = learned[k], base = k === 1 && first ? first : k ? field : lead;
      const modelMass = row.reduce((a, v) => a + v, 0), baseMass = base.reduce((a, v) => a + v, 0);
      if (!(baseMass > 0 && modelMass > 0)) return;
      let sum = 0;
      for (let i = 0; i < count; i++) {
        sum += (1 - policyWeight) * base[i] / baseMass + policyWeight * row[i] / modelMass;
        row[i] = sum;
      }
      row[count - 1] = 1;
    }
    let seed = 0x7ad4b961;
    function random() {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    }
    let sum = 0, squares = 0;
    const trials = 12288;
    for (let d = 0; d < trials; d++) {
      if (!(d & 127) && performance.now() >= stop) return;
      used.fill(0);
      let pot = gross, ties = 1, extra = 0;
      for (let pos = 0; pos < opponents; pos++) {
        let hand, tries = 0;
        do {
          if (++tries > 128) return;
          const u = random();
          if (pos <= paid) {
            const row = learned[pos];
            let a = 0, b = count - 1;
            while (a < b) {
              const mid = (a + b) >> 1;
              if (row[mid] <= u) a = mid + 1;
              else b = mid;
            }
            hand = a;
          } else hand = Math.floor(u * count);
        } while (used[left[hand]] || used[right[hand]]);
        used[left[hand]] = used[right[hand]] = 1;
        if (pos > paid) {
          let chance = future[extra][hand];
          if (policy) chance = (1 - fieldWeight) * chance + fieldWeight * policy(pos + 1, paid + 1 + extra, legal[hand].rank);
          if (random() >= chance) continue;
          pot += call;
          extra++;
        }
        if (scores[hand] > 0) { pot = 0; break; }
        if (!scores[hand]) ties++;
      }
      const net = netPot(pot, rake) / ties - call;
      sum += net;
      squares += net * net;
    }
    const ev = sum / trials;
    const error = Math.sqrt(Math.max(0, squares / trials - ev * ev) / (trials - 1));
    return { ev, error };
  }
  function repeatRiverLead(opponents) {
    const bettor = opponents.find(p => p.thisStageActionDone === 'raise');
    if (!bettor || !validId(bettor.authUserId)) return;
    const lead = currentPostflopBet(bettor, 2);
    if (!pricedRiverLead(lead) || !lead.size || lead.fieldSize < 4 || lead.fieldSize > 5) return;
    const bands = loadReads()[readKey(bettor.authUserId, 'multiway:' + lead.size)]?.shortRiver;
    if (!Array.isArray(bands) || bands.length < 6 || bands.length > 32 ||
        !bands.every(b => b === 0 || b === 1 || b === 2)) return;
    if (bands.slice(-4).includes(0)) return;
    const strong = bands.filter(b => b === 2).length, weak = bands.filter(b => b === 0).length;
    if (bands.length >= 12 && strong * 3 >= bands.length * 2 && weak * 4 <= bands.length &&
        bands.slice(-8).filter(b => b === 2).length >= 5) {
      const recentStrong = bands.slice(-3).filter(b => b === 2).length;
      const earlier = bands.length - 3;
      const earlierMedium = earlier - weak - (strong - recentStrong);
      return { shown: bands.length, total: bands.length - weak, strong,
        recent: earlier >= 12 && earlierMedium * 10 <= earlier && recentStrong < 2
          ? { shown: 3, total: 3, strong: recentStrong, changed: true } : undefined };
    }
    if (bands.slice(-6).every(b => b === 2)) return { shown: 6, total: 6, strong: 6 };
  }
  function resolvedRiverFold(legal, opponents, paid, call, gross, rake, stop) {
    const reads = loadReads(postflopReadsKey);
    const callers = opponents.filter(p => p.thisStageActionDone === 'call' && p.totalStageBetsMade === call);
    const eligible = callers.length === paid && callers.every(p => {
      const id = p.authUserId, seen = riverDefenses.get(id);
      if (!validId(id) || !seen?.called || riverDefenseShift(reads, id, seen.price) < 0) return false;
      const recent = reads[riverDefenseKey(id, seen.price)]?.decisions;
      return recent === undefined || (Array.isArray(recent) && recent.length <= 8 &&
        recent.every(v => v === 0 || v === 1) && recent.filter(Boolean).length < 5);
    });
    if (!eligible) return;
    const pot = gross - (paid + 2) * call;
    const policy = solveRiver(pot, call, opponents.length, rake, stop - 80);
    if (!policy) return;
    const resolved = populationRiver(legal, call, gross, paid, rake, null, stop - 40, 0.25, 0.25, opponents.length, true, 0, 0, policy);
    if (!resolved || performance.now() >= stop - 50 || resolved.ev + 3 * resolved.error >= -0.20 * call) return;
    const air = legal.filter(p => p.rank < 0.4).length;
    const value = legal.filter(p => p.rank >= 0.63).length;
    const bluff = paid >= 2 ? 0.25 : 0.38;
    const stress = (seat, count, q) => {
      if (!seat) return q < 0.4 ? bluff / air : q >= 0.63 ? (1 - bluff) / value : 0;
      if (seat <= paid) return Number(q >= (paid >= 2 ? 0.61 : 0.56));
      const price = call / (pot + (count + 2) * call);
      return 0.03 + 0.97 / (1 + Math.exp(44 * (0.73 + 0.5 * (price - 0.21) - q)));
    };
    const wide = air && value && populationRiver(legal, call, gross, paid, rake, null, stop - 30,
      1, 1, opponents.length, true, 0, 0, stress);
    if (!wide || performance.now() >= stop - 40 || wide.ev + 3 * wide.error >= 0) return;
    const above = (q, width, edge) => Math.min(1, Math.max(0, 0.5 + (q - edge) / width));
    const low = legal.reduce((n,p) => n + 1 - above(p.rank, p.width, 0.40), 0);
    const high = legal.reduce((n,p) => n + above(p.rank, p.width, 0.63), 0);
    const split = (seat, count, q, width) => {
      if (!seat) return bluff * (1 - above(q, width, 0.40)) / low + (1 - bluff) * above(q, width, 0.63) / high;
      if (seat <= paid) return above(q, width, paid >= 2 ? 0.61 : 0.56);
      return stress(seat, count, q);
    };
    const tied = low && high && populationRiver(legal, call, gross, paid, rake, null, stop - 25,
      1, 1, opponents.length, true, 0, 0, split);
    if (tied && performance.now() < stop - 25 && tied.ev + 3 * tied.error < 0) return resolved;
  }
  function reviewRiverOvercall(gm, player, hole, board, opponents, call, result, decision, deadline) {
    const blind = gm.state.gameSettings.big_blind, paid = result.observedCalls;
    const priorSpot = blind === 20000 && !gm.state.tournamentId && gm.state.players.length === 9 &&
      (paid === 1 || paid === 2) && call >= 9 * blind;
    if (!(blind > 0 && opponents.length >= 1 && opponents.length <= 9) ||
        !Number.isInteger(paid) || paid < 0 || paid >= opponents.length ||
        (result.pendingCallCount ?? 0) !== opponents.length - 1 - paid ||
        gm.state.tableData.totalRaisesDone !== 1 || result.raiseCalls || result.riverCommitmentBlocked ||
        result.riverUnbeatable || result.minPayout >= call || player.totalStageBetsMade !== 0 ||
        !(call <= player.stack && call >= blind) ||
        opponents.filter(p => p.totalStageBetsMade === call).length !== paid + 1 ||
        opponents.some(p => p.totalBetsMade - p.totalStageBetsMade !== player.totalBetsMade ||
          (p.totalStageBetsMade !== call && (p.totalStageBetsMade !== 0 || p.stack < call))) ||
        gm.state.players.some(p => p.totalBetsMade > player.totalBetsMade + call)) return decision;
    const gross = gm.state.players.reduce((sum, p) => sum + p.totalBetsMade, call);
    const stop = Math.min(deadline - 120, performance.now() + 300);
    if (!(stop > performance.now() + 60)) return decision;
    const legal = riverReviewPairs(gm, hole, board), rake = tableRake(gm);
    const ordinary = populationRiver(legal, call, gross, paid, rake, result.leadHistory, stop, 0, 0, opponents.length);
    if (!ordinary || ordinary.ev + 3 * ordinary.error >= -0.04 * call) return decision;
    const loose = populationRiver(legal, call, gross, paid, rake, null, stop, 0, 0, opponents.length, true);
    if (!loose || performance.now() >= stop) return decision;
    if (!priorSpot || loose.ev + 3 * loose.error >= -0.04 * call) {
      const upper = loose.ev + 3 * loose.error;
      const downside = ordinary.ev + 3 * ordinary.error;
      if (downside + 1.5 * upper < 0 && (paid >= 2 || upper < -0.04 * call) &&
          opponents.filter(p => p.thisStageActionDone === 'raise' && p.totalStageBetsMade === call).length === 1 &&
          !result.observedReRaise && !result.observedPostflopReraise && !result.historyStreets &&
          !result.preflopReadSamples && !result.leadHistory && stop - performance.now() > 90) {
        const resolved = resolvedRiverFold(legal, opponents, paid, call, gross, rake, stop);
        if (resolved) {
          return { ...decision, type: 'fold', data: {}, bigCall: undefined, riverEVValidated: false,
            callEV: resolved.ev, rangeLow: Math.min(ordinary.ev, resolved.ev), rangeHigh: loose.ev, riverSolved: true };
        }
      }
      if (!priorSpot || opponents.length > 4) return decision;
      const severe = loose.ev <= 0.25 * call && ordinary.ev + loose.ev + 3 * (ordinary.error + loose.error) < -0.40 * call;
      const reads = loadReads(postflopReadsKey);
      if (firstRiverCalls.size === 1) {
        const [id, first] = firstRiverCalls.entries().next().value;
        const caller = opponents.find(p => p.authUserId === id && p.thisStageActionDone === 'call' &&
          p.totalStageBetsMade === call && p.turnsMadeThisStage === first.turns && p.totalBetsMade === first.paid);
        const seen = riverDefenses.get(id), prior = reads[first.key];
        const defense = seen && reads[riverDefenseKey(id, seen.price)];
        const shown = prior?.shown;
        if (caller && seen?.called && defense?.total >= 24 && Number.isFinite(defense.total) && defense.continued >= 0 &&
            defense.continued <= 0.35 * defense.total && Array.isArray(defense.decisions) && defense.decisions.length === 8 &&
            defense.decisions.every(v => v === 0 || v === 1) && defense.decisions.filter(Boolean).length < 5 &&
            Array.isArray(shown) && shown.length === 16 && prior.total >= 16 &&
            shown.every(v => v === 0 || v === 1) && shown.filter(Boolean).length >= 15 &&
            shown.slice(-5).every(Boolean) && Array.isArray(prior.recent) && !prior.recent.includes(observedHand)) {
          const priced = populationRiver(legal, call, gross, paid, rake, null, stop, 0, 0, opponents.length, true, 0, 0.16);
          if (priced && performance.now() < stop && priced.ev + 3 * priced.error < -0.04 * call) {
            return { ...decision, type: 'fold', data: {}, bigCall: undefined, riverEVValidated: false,
              callEV: priced.ev, rangeLow: Math.min(ordinary.ev, priced.ev), rangeHigh: loose.ev, firstCallerSamples: shown.length };
          }
        }
      }
      if (!severe) {
        const needsReads = upper > 0.25 * call || downside + 2 * upper >= 0;
        const callerReview = paid === 2 && opponents.length === paid + 1 && call >= gross - (2 + paid) * call &&
          downside < -0.5 * call && downside + upper < -0.20 * call;
        const made = gm.handsEvaluator.evaluatePlayerHand(hole, board).winType;
        if (['full_house', 'four_of_a_kind', 'straight_flush'].includes(made)) return decision;
        if (needsReads) {
          if (!['one_pair', 'two_pair', 'three_of_a_kind'].includes(made)) return decision;
          if (!callerReview) {
            const lead = repeatRiverLead(opponents);
            if (!lead || opponents.some(p => {
              const seen = riverDefenses.get(p.authUserId);
              return seen?.called && riverDefenseShift(reads, p.authUserId, seen.price) < 0;
            })) return decision;
            const priced = populationRiver(legal, call, gross, paid, rake, lead, stop, 0, 0, opponents.length, true);
            if (!priced || performance.now() >= stop || priced.ev + 3 * priced.error >= -0.04 * call) return decision;
            if (lead.recent && paid === 1) {
              const caller = opponents.find(p => p.thisStageActionDone === 'call' && p.totalStageBetsMade === call);
              const seen = caller && riverDefenses.get(caller.authUserId);
              const read = seen?.called && reads[riverDefenseKey(caller.authUserId, seen.price)];
              const recent = read?.decisions;
              const count = Array.isArray(recent) && recent.length === 8 && recent.every(v => v === 0 || v === 1)
                ? recent.filter(Boolean).length : 0;
              if (count >= 6 && Number.isFinite(read.total) && read.total >= 24 &&
                  read.continued >= count && (read.continued - count) * 4 <= read.total - 8) {
                const thin = populationRiver(legal, call, gross, paid, rake, lead.recent, stop, 0, 0, opponents.length);
                if (thin && performance.now() < stop && thin.ev - 3 * thin.error > 0.04 * call) return decision;
              }
            }
            return { ...decision, type: 'fold', data: {}, bigCall: undefined, riverEVValidated: false,
              callEV: priced.ev, rangeLow: Math.min(ordinary.ev, priced.ev), rangeHigh: loose.ev, repeatLeadSamples: lead.shown };
          }
          const callers = opponents.filter(p => p.thisStageActionDone === 'call' && p.totalStageBetsMade === call);
          if (callers.length !== paid) return decision;
          let shift = 0.10;
          for (const p of callers) {
            const id = p.authUserId, seen = riverDefenses.get(id);
            if (!seen?.called || !(seen.price > 0)) return decision;
            const read = reads[riverDefenseKey(id, seen.price)];
            if (!Number.isFinite(read?.total) || read.total < 20 || !Number.isFinite(read.continued)) return decision;
            shift = Math.min(shift, riverDefenseShift(reads, id, seen.price));
          }
          if (shift < 0.05) return decision;
          const adjusted = populationRiver(legal, call, gross, paid, rake, null, stop, 0, 0, opponents.length, true, shift);
          if (!adjusted || performance.now() >= stop || adjusted.ev + 3 * adjusted.error >= 0.25 * call) return decision;
          return { ...decision, type: 'fold', data: {}, bigCall: undefined, riverEVValidated: false,
            callEV: (ordinary.ev + 2 * adjusted.ev) / 3, rangeLow: Math.min(ordinary.ev, adjusted.ev), rangeHigh: loose.ev };
        }
        if (result.leadHistory) {
          const neutral = populationRiver(legal, call, gross, paid, rake, null, stop, 0, 0, opponents.length);
          if (!neutral || performance.now() >= stop || neutral.ev + 3 * neutral.error + 2 * upper >= 0) return decision;
        }
      }
      if (opponents.some(p => {
        const seen = riverDefenses.get(p.authUserId);
        return seen?.called && riverDefenseShift(reads, p.authUserId, seen.price) < 0;
      })) return decision;
      return { ...decision, type: 'fold', data: {}, bigCall: undefined, riverEVValidated: false,
        callEV: severe ? (ordinary.ev + loose.ev) / 2 : (ordinary.ev + 2 * loose.ev) / 3,
        rangeLow: Math.min(ordinary.ev, loose.ev), rangeHigh: Math.max(ordinary.ev, loose.ev) };
    }
    const high = Math.max(ordinary.ev, loose.ev);
    return { ...decision, type: 'fold', data: {}, bigCall: undefined, riverEVValidated: false,
      callEV: high, rangeLow: Math.min(ordinary.ev, loose.ev), rangeHigh: high };
  }
  function reviewFullRiverPrice(gm, player, hole, board, opponents, call, result, decision, deadline) {
    const blind = gm.state.gameSettings.big_blind, paid = result.observedCalls, read = result.leadHistory;
    const calling = decision.type === 'call';
    const sparse = !(read?.shown >= 5 || result.multiwayReadSamples >= 12 || result.historyStreets ||
      result.preflopReadSamples || result.observedReRaise || result.observedPostflopReraise);
    if (calling && (result.riverUnbeatable || result.minPayout >= call || (!sparse && (!paid || decision.callEV >= call)))) return decision;
    if (blind !== 20000 || gm.state.tournamentId || gm.state.players.length !== 9 ||
        gm.state.tableData.totalRaisesDone !== 1 || !Number.isInteger(paid) || paid < 0 || paid > 2 ||
        result.pendingCallCount !== 7 - paid || result.raiseCalls || result.riverCommitmentBlocked ||
        !(call >= (sparse ? 9 : 10) * blind && call <= 36 * blind && call <= player.stack && decision.callEV >= -0.8 * call) ||
        player.totalStageBetsMade || opponents.some(p => p.totalBetsMade - p.totalStageBetsMade !== player.totalBetsMade ||
          (p.totalStageBetsMade !== call && (p.totalStageBetsMade !== 0 || p.stack < call)))) return decision;
    const stop = Math.min(deadline - 100, performance.now() + 350);
    if (!(stop > performance.now() + 50)) return decision;
    const legal = riverReviewPairs(gm, hole, board);
    const air = legal.filter(p => p.rank <= 0.36), used = new Uint8Array(47);
    const gross = gm.state.players.reduce((sum, p) => sum + p.totalBetsMade, call);
    const rake = tableRake(gm), estimates = [], errors = [], reserve = Math.max(blind, call * 0.07);
    if (sparse) {
      const model = populationRiver(legal, call, gross, paid, rake, read, stop);
      if (model && performance.now() < stop) {
        const margin = 2 * model.error + 0.04 * call;
        if (Math.abs(model.ev) > margin) {
          const accept = model.ev > 0;
          return { ...decision, type: accept ? 'call' : 'fold', data: {}, bigCall: undefined,
            callEV: model.ev, rangeLow: model.ev - 2 * model.error, rangeHigh: model.ev + 2 * model.error,
            riverEVValidated: accept };
        }
      }
      if (call < 10 * blind || (calling && (!paid || decision.callEV >= call))) return decision;
    }
    const strongRun = read?.shown <= 6 && read.strong >= 4;
    const centralWeight = read?.shown >= 12 && read.strong * 2 <= read.total && read.recentStrong < 0.5 ? 2 : 1;
    let unanimous = true;
    const weak = read ? read.shown - read.total : 0, weight = Math.min(1, 8 / Math.max(1, read?.shown || 0));
    let state = 0x6d2b79f5;
    function random() {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) / 4294967296;
    }
    function draw(range) {
      for (let n = 0; n < 128; n++) {
        const p = range[Math.floor(random() * range.length)];
        if (p && !used[p.i] && !used[p.j]) {
          used[p.i] = used[p.j] = 1;
          return p;
        }
      }
    }
    for (const [bluff, width, caller, cutoff] of [[0.10, 0.16, 0.22, 0.87], [0.24, 0.24, 0.29, 0.81], [0.36, 0.37, 0.40, 0.71]]) {
      const rate = (16 * bluff + weight * weak) / (16 + weight * (read?.shown || 0));
      const value = legal.filter(p => p.rank >= 1 - width);
      const callers = legal.filter(p => p.rank >= 1 - caller);
      const trials = 8192;
      let sum = 0, squares = 0;
      for (let d = 0; d < trials; d++) {
        if (!(d & 127) && performance.now() >= stop) return decision;
        used.fill(0);
        let pot = gross, ties = 1;
        for (let seat = 0; seat < 8; seat++) {
          const p = draw(!seat ? (random() < rate ? air : value) : seat <= paid ? callers : legal);
          if (!p) return decision;
          if (seat > paid) {
            const threshold = cutoff + 0.35 * (call / (pot + call) - 0.2);
            if (random() > 0.02 + 0.96 / (1 + Math.exp(55 * (threshold - p.rank)))) continue;
            pot += call;
          }
          if (p.cmp > 0) { pot = 0; break; }
          if (!p.cmp) ties++;
        }
        const net = netPot(pot, rake) / ties - call;
        sum += net;
        squares += net * net;
      }
      const ev = sum / trials, se = Math.sqrt(Math.max(0, squares / trials - ev * ev) / (trials - 1));
      if (calling) {
        if (!(ev + 3 * se < -reserve)) return decision;
      } else {
        if (!(ev - 3 * se > reserve)) unanimous = false;
        if (!(ev > -reserve) && (strongRun || estimates.length)) return decision;
        if (estimates.length === 1 && estimates[0] <= -reserve &&
            !(ev > 2 * reserve && estimates[0] + centralWeight * ev > 2 * Math.hypot(errors[0], centralWeight * se))) return decision;
        errors.push(se);
      }
      estimates.push(ev);
    }
    if (calling) return { ...decision, type: 'fold', data: {}, bigCall: undefined, riverEVValidated: false,
      callEV: Math.max(...estimates), rangeLow: Math.min(...estimates), rangeHigh: Math.max(...estimates) };
    if (!unanimous) {
      const [tight, central, loose] = estimates;
      const cautious = (tight + centralWeight * central) / (1 + centralWeight);
      const mean = tight <= -reserve ? cautious : (tight + 2 * central + loose) / 4;
      if (!(central > 2 * reserve && loose > 2 * reserve && (tight <= -reserve || mean > 2 * reserve))) return decision;
      return { ...decision, type: 'call', data: {}, bigCall: undefined, riverEVValidated: true,
        callEV: mean, rangeLow: Math.min(...estimates), rangeHigh: Math.max(...estimates) };
    }
    return { ...decision, type: 'call', data: {}, bigCall: undefined, riverEVValidated: true,
      callEV: Math.min(...estimates), rangeLow: Math.min(...estimates), rangeHigh: Math.max(...estimates) };
  }
  function riverReviewPairs(gm, hole, board) {
    const pool = remainingDeck(gm, [], board), pairs = [], hero = scoreSeven([...board, ...hole]);
    const blocked = new Set(hole.map(rankedCard));
    for (let i = 1; i < pool.length; i++) for (let j = 0; j < i; j++) {
      const score = scoreSeven([...board, pool[i], pool[j]]);
      pairs.push({ i, j, score, cmp: Math.sign(score - hero) });
    }
    pairs.sort((a, b) => a.score - b.score);
    for (let i = 0, j; i < pairs.length; i = j) {
      j = i + 1;
      while (j < pairs.length && pairs[j].score === pairs[i].score) j++;
      for (let k = i; k < j; k++) {
        pairs[k].rank = (i + j) / (2 * pairs.length);
        pairs[k].width = (j - i) / pairs.length;
      }
    }
    return pairs.filter(p => !blocked.has(rankedCard(pool[p.i])) && !blocked.has(rankedCard(pool[p.j])));
  }
  function planTurn(gm, player, hole, board, opponents, limits, roll, decisionDeadline) {
    let result = equity(gm, hole, board, opponents, limits.min_bet, player, decisionDeadline);
    const position = positionOf(gm, player);
    const blind = gm.state.gameSettings.big_blind;
    const insufficient = result.insufficientEvidence || (!result.riverCommitmentBlocked && !Number.isFinite(result.value));
    const premium = board.length === 0 && blind > 0 && premiumPreflop(gm, player, opponents, hole, limits, blind, insufficient);
    if (insufficient) {
      if (premium) return { result, position, decision: premium };
      const call = limits.min_bet;
      if (!board.length && gm.state.players.length === 9 && (position === 'UTG' || position === 'MP') &&
          call === blind && blind > 0 && player.stack >= 20 * blind && player.totalStageBetsMade === 0 &&
          !player.turnsMadeThisStage && opponents.every(p => !p.turnsMadeThisStage && !p.thisStageActionDone &&
            p.stack > 0 && p.totalStageBetsMade === (p.posType === gm.state.bigBlindSeatPos ? blind :
              p.posType === gm.state.smallBlindSeatPos ? gm.state.gameSettings.small_blind : 0))) {
        const first = preflopAdjustment(gm, player, opponents, hole, limits, position, roll);
        if (first?.preflop === 'position-based open' && first.data.raiseAmount === openingTarget(position, 0, blind)) {
          return { result, position, decision: first };
        }
      }
      if (board.length === 5 && opponents.length > 1 && result.riverUnbeatable && call > 0 && call <= player.stack) {
        const layers = showdownLayers(gm.state.players, player, opponents, call, tableRake(gm));
        const minimum = layerPayout(layers, opponents.map(() => result.riverCanTie ? 0 : 1));
        if (Number.isFinite(minimum) && Math.floor(minimum) >= call) {
          return { result, position, decision: { type: 'call', data: {}, guaranteedRiverCall: true } };
        }
      }
      return { result, position, decision: { type: limits.min_bet === 0 ? 'check' : 'fold', data: {}, insufficientEvidence: true } };
    }
    const opening = board.length === 0 ? preflopAdjustment(gm, player, opponents, hole, limits, position, roll) : undefined;
    const candidates = premium && !premium.preferModel ? limits : valueBetLimits(gm, player, hole, board, opponents, limits, result, opening);
    let normal = choose(gm, player, candidates, result, board.length, opponents.length, board, roll, decisionDeadline);
    if (board.length === 5 && opponents.length === 1 && limits.min_bet > 0 &&
        (normal.type === 'call' || normal.type === 'fold') && result.bluffRates) {
      const call = limits.min_bet;
      const cap = player.totalBetsMade + call;
      const gross = gm.state.players.reduce((sum, p) => sum + Math.min(cap, p.totalBetsMade), call);
      result = riverCallModel(result, opponents[0], call, gross, currentPostflopBet(opponents[0], 2), player.stack);
      if (result.riverLead) normal = { ...normal, ...riverCallAssessment(result, call, netPot(gross, tableRake(gm))) };
    }
    if (premium) {
      if (premium.preferModel && (normal.type === 'raise' || normal.type === 'call')) return { result, position, decision: normal };
      return { result, position, decision: { ...premium, odds: normal.odds, callEV: normal.callEV } };
    }
    let decision = reviewLateCall(result, normal, limits.min_bet, board.length === 5);
    if (board.length === 5 && opponents.length === 8 && (decision.type === 'fold' || decision.type === 'call')) {
      decision = reviewFullRiverPrice(gm, player, hole, board, opponents, limits.min_bet, result, decision, decisionDeadline);
    }
    if (board.length === 5 && decision.type === 'call' && limits.min_bet > 0) {
      decision = reviewRiverOvercall(gm, player, hole, board, opponents, limits.min_bet,
        opponents.length === 1 ? { ...result, observedCalls: 0 } : result, decision, decisionDeadline);
    }
    const modeledOpen = Boolean(result.preflopGroups?.length || result.threePlayerPreflopGroups?.length || result.wideRows?.length);
    if (opening && !modeledOpen && (normal.type !== 'raise' || !normal.raise)) {
      const amount = opening.data?.raiseAmount ?? 0;
      const cap = Math.min(player.stack, Math.max(0, ...opponents.map(p => (p.stack || 0) + (p.totalStageBetsMade || 0))));
      const short = cap <= 10 * (gm.state.gameSettings.big_blind || 1);
      // Positional opening rules apply only to first-in/limped pots, not as a
      // universal override. Require adequate equity for short-stack commits.
      const lower = result.value - 1.0 * (result.error || 0);
      const lateOpen = opening.preflop === 'position-based open' && (position === 'BTN' || position === 'CO') &&
        normal.type === 'fold' && !short && amount <= 0.15 * cap &&
        opponents.every(p => p.stack > 0 && p.totalStageBetsMade <= blind);
      const equityFloor = 1 / (opponents.length + 1) + (lateOpen ? -0.045 : 0.025);
      if (opening.type !== 'raise' ? normal.type !== 'fold' :
          amount <= player.stack && (short ? lower >= 0.48 : lower >= equityFloor)) {
        decision = { ...normal, ...opening, raise: undefined };
      }
    }
    if (board.length === 0 && !modeledOpen && gm.state.tableData.totalRaisesDone === 0 &&
        decision.type === 'raise' && !opening && position !== 'BB') {
      decision = { ...decision, type: limits.min_bet === 0 ? 'check' : normal.callEV > 0 ? 'call' : 'fold', data: {}, raise: undefined };
    }
    if (!board.length && closeOpeningCall(gm, player, opponents, hole, limits.min_bet, result, decision)) {
      return { result, position, decision: { ...decision, type: 'call', data: {}, closePreflopCall: true } };
    }
    if (candidates !== limits && candidates.max_raise < limits.min_raise) decision.valueOnly = true;
    return { result, decision, position };
  }
  function submitPendingMove(gm, turn, identity) {
    const latest = gm.playerTurn.getPlayerTurnBetLimits();
    const { decision, state, review } = pendingMove;
    cancelPendingMove();
    if (decisionState(gm, latest) !== state) return false;
    const submitted = protectRiverSubmission(gm, latest, decision);
    if (!enabled || !ready(gm) || key(gm) !== turn || tableEligibility(gm) !== null ||
        gm.playerTurn.player?.pendingSetAway) return false;
    if (decisionState(gm, gm.playerTurn.getPlayerTurnBetLimits()) !== state) return false;
    const currentPlayer = gm.playerTurn.player;
    const extra = submitted.data?.raiseAmount - latest.min_bet;
    const legal = submitted.type === 'fold' || (submitted.type === 'check' && latest.min_bet === 0) ||
      (submitted.type === 'call' && latest.min_bet > 0 && latest.min_bet <= currentPlayer.stack) ||
      (submitted.type === 'raise' && Number.isFinite(extra) && extra >= latest.min_raise && latest.min_raise > 0 &&
        extra <= latest.max_raise && submitted.data.raiseAmount <= currentPlayer.stack && gm.game.canPlayerRaise(currentPlayer));
    if (!legal) { diagnostic.textContent = 'Action no longer legal. Waiting for updated game state.'; return false; }
    if ((turnClock(gm)?.remaining ?? Infinity) <= 0) {
      diagnostic.textContent = 'The turn clock expired. Waiting for the next turn.';
      return true;
    }
    lastTurn = turn;
    if (identity) {
      submittedTurn = { table: tablePath, key: identity, at: Date.now() };
      saveSession({ submittedTurn });
    }
    const chips = submitted.type === 'raise' ? submitted.data.raiseAmount : submitted.type === 'call' ? latest.min_bet : 0;
    const street = gm.stage.getStageType?.(gm.stage.currentStageID)?.replaceAll('_', ' ');
    const hand = gm.state.gameNumber;
    const level = currentPlayer.totalStageBetsMade + latest.min_bet;
    const blind = gm.state.gameSettings.big_blind;
    const priorRaises = gm.state.tableData.totalRaisesDone;
    const raiseOpen = latest.min_raise > 0 && gm.game.canPlayerRaise(currentPlayer) &&
      gm.state.players.some(p => p !== currentPlayer && p.playState === 'playing' &&
        effectiveStackAfterCall(currentPlayer, p, latest.min_bet) > 0);
    const sample = review && riverSample(gm, currentPlayer, submitted, latest, chips, review);
    gm.player.performAction(submitted.type, submitted.data);
    if (sample) reviewing = sample;
    if (street === 'pre flop' && blind > 0) {
      const label = submitted.type === 'raise'
        ? 'raise to ' + Number(((level + chips - latest.min_bet) / blind).toFixed(2)) + ' BB' : submitted.type;
      lastPreflop.textContent = 'Preflop #' + hand + ' · ' + priorRaises + ' prior raise' + (priorRaises === 1 ? '' : 's') +
        ' · facing ' + Number((level / blind).toFixed(2)) + ' BB · sent ' + label +
        (submitted.preflop ? ' · ' + submitted.preflop : '') + (!raiseOpen ? ' · raising closed' : '');
    }
    lastAction.textContent = 'Last sent by ' + displayVersion + ' · ' + [street, submitted.type, chips > 0 ? chips.toLocaleString() + ' chips' : '']
      .filter(Boolean).join(' · ');
    if (submitted.riverCommitmentBlocked) {
      status.textContent = submitted.type.toUpperCase() + ' · river commitment protection';
      lastAction.textContent += ' · river protection';
    }
    if (Number.isFinite(hand)) lastAction.textContent += ' · hand ' + hand;
    if (submitted.bigCall) {
      const { cautious, margin } = submitted.bigCall;
      lastAction.textContent += ' · priced ' + latest.min_bet.toLocaleString() +
        ' · conservative call EV ' + Math.round(cautious).toLocaleString() +
        ' · required ' + Math.ceil(margin).toLocaleString();
    }
    diagnostic.textContent = 'Move submitted for this turn.';
    return true;
  }
  function riverSample(gm, hero, move, limits, chips, review) {
    try {
      const state = gm.state, number = state.gameNumber, table = roomId || gm.room?.isInRoomId;
      if (!table || !Number.isSafeInteger(number) || state.tournamentId || state.players.length !== 9 ||
          state.gameSettings.big_blind !== 20000 || gm.playerData?.id !== hero.authUserId ||
          !validId(hero.authUserId) || !Number.isSafeInteger(hero.stack) || !Number.isSafeInteger(hero.totalBetsMade)) return;
      const cards = list => list.map(c => c.value + c.suite[0]).join(' ');
      const entry = { action: move.type, chips, toCall: limits.min_bet, stack: hero.stack,
        pot: state.players.reduce((n,p) => n + p.totalBetsMade, 0), raises: state.tableData.totalRaisesDone,
        live: state.players.filter(p => p.playState === 'playing').length, priorCalls: review.priorCalls,
        callEV: Number.isFinite(move.callEV) ? move.callEV : null, equity: review.equity,
        position: review.position, elapsedMS: Math.round(turnClock(gm)?.elapsed ?? performance.now() - plannedTurn.seenAt),
        sizes: move.raise?.mixedSizes, sizing: move.raise?.sizing, raiseSolver: move.raise?.raiseSolver, firstCallerSamples: move.firstCallerSamples,
        leadSamples: move.repeatLeadSamples,
        seats: state.players.map(p => ({hero:p === hero, active:p.playState === 'playing', action:p.thisStageActionDone,
          committed:p.totalBetsMade, river:p.totalStageBetsMade, behind:p.stack})) };
      const same = reviewing?.number === number && reviewing.table === table && reviewing.id === hero.authUserId &&
        reviewing.seat === hero.id;
      if (same && reviewing.expected !== hero.totalBetsMade) return;
      const row = same ? reviewing.row : { hole: cards(review.hole), board: cards(review.board), actions: [] };
      return { number, table, id: hero.authUserId, seat: hero.id, expected: hero.totalBetsMade + chips,
        row: { ...row, actions: [...row.actions, entry] } };
    } catch { return undefined; }
  }
  function finishReview(net, reason) {
    const row = reviewing.row;
    reviewing = undefined;
    riverHistory.push({ ...row, net, reason });
    if (riverHistory.length > 500) riverHistory.shift();
    const settled = riverHistory.filter(r => Number.isFinite(r.net));
    const calls = settled.filter(r => r.actions[0].action === 'call');
    const chips = calls.reduce((n,r) => n + r.net, 0);
    riverReport.textContent = 'River calls · ' + calls.length + ' · ' + (chips / 20000).toFixed(2) +
      ' BB net · ' + (riverHistory.length - settled.length) + ' unresolved rivers';
    exportReview.hidden = false;
  }
  function settleReview(gm) {
    const h = reviewing;
    if (!h) return;
    try {
      const state = gm.state, stage = gm.stage.getStageType(gm.stage.currentStageID);
      const hero = state.players.find(p => p.authUserId === h.id && p.id === h.seat);
      if (h.table !== (roomId || gm.room?.isInRoomId) || gm.playerData?.id !== h.id || !hero ||
          state.tournamentId || state.gameSettings.big_blind !== 20000 || !Number.isSafeInteger(hero.stack) ||
          !Number.isSafeInteger(hero.totalBetsMade) || hero.stack < 0 || hero.totalBetsMade < 0 ||
          state.gameNumber < h.number || state.gameNumber > h.number + 1) return finishReview(null, 'discontinuity');
      if (stage === 'river' && state.gameNumber === h.number) return;
      const start = h.row.actions[0].stack;
      const spent = h.row.actions.reduce((n,a) => n + a.chips, 0);
      if (stage === 'showdown') {
        if (!gm.data?.forceDisplayTotalPotAsZero) return;
        if (hero.totalBetsMade !== h.expected) return finishReview(null, 'unconfirmed');
        if (refillStackBefore !== undefined) return finishReview(null, 'refill');
        const net = hero.stack - start;
        const ceiling = state.players.reduce((s,p) => s + p.totalBetsMade, 0) - spent;
        if (!(net >= -spent && net <= ceiling)) return finishReview(null, 'stack change');
        if (hero.stack === 0 && hero.playState === 'bankrupted') return finishReview(net);
        h.settled = hero.stack;
        return;
      }
      if (state.gameNumber !== h.number + 1 || !['pre_flop','flop','turn','river'].includes(stage)) return;
      if (h.settled === undefined || refillStackBefore !== undefined || hero.stack + hero.totalBetsMade !== h.settled) {
        return finishReview(null, 'unverified payout');
      }
      finishReview(h.settled - start);
    } catch { reviewing = undefined; }
  }
  function downloadReview() {
    const content = JSON.stringify({version:displayVersion, blind:20000, unit:'chips',
      netFrom:'stack before first submitted river decision', hands:riverHistory}, null, 2);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([content], {type:'application/json'}));
    link.download = 'macau-river-' + Date.now() + '.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  function tick() {
    if (!enabled || recovery.reloading) return;
    let fault;
    let grace;
    try {
      const gm = gameWindow.GameManager;
      if (exitRequested) {
        if (gm?.data?.thisPlayerExistingLobby !== false || Date.now() - exitSentAt < 8000) return;
        exitRequested = false;
        aloneSince = undefined;
        saveSession({ ring: { ...session.ring, phase: 'joined' } });
      }
      const issue = tableRecoveryIssue(gm);
      if (issue) {
        cancelPendingMove();
        diagnostic.textContent = issue.message;
        fault = issue.suspend ? null : issue.message;
        grace = issue.grace;
        if (!issue.loading) return;
      }
      // Require a verified virtual-chip table and the live minimum blind on every street.
      const eligibilityIssue = tableEligibility(gm);
      if (eligibilityIssue) {
        cancelPendingMove();
        diagnostic.textContent = eligibilityIssue;
        return;
      }
      settleReview(gm);
      observeRaiseResponses(gm);
      observePostflop(gm);
      if (reseatIfEmpty(gm) || waitForRebuy(gm) || waitForAway(gm) || waitForSeat(gm)) return;
      observeRanges(gm);
      const waiting = waitingReason(gm);
      if (waiting) {
        cancelPendingMove();
        diagnostic.textContent = waiting;
        return;
      }
      const turn = key(gm);
      const identity = tablePath && submittedTurnIdentity(gm);
      const submittedAge = Date.now() - submittedTurn?.at;
      if (turn === lastTurn ||
          (identity && submittedTurn?.key === identity && submittedAge >= 0 && submittedAge < 1800000)) {
        diagnostic.textContent = 'Move submitted for this turn.';
        return;
      }
      if (plannedTurn?.key !== turn) plannedTurn = { key: turn, seenAt: performance.now(), sizeRoll: Math.random(), paceRoll: Math.random() };
      const clock = turnClock(gm);
      if (clock && clock.remaining <= 0) {
        cancelPendingMove();
        diagnostic.textContent = 'The turn clock expired. Waiting for the next turn.';
        return;
      }
      // A queued decision can outlive a correction to stacks, cards or limits.
      // Replan on the first changed snapshot while the turn still has time.
      if (pendingMove?.turn === turn &&
          pendingMove.state !== decisionState(gm, gm.playerTurn.getPlayerTurnBetLimits())) {
        cancelPendingMove();
      }
      if (pendingMove?.turn === turn) {
        if ((clock?.remaining ?? Infinity) > sendReserveMS && performance.now() < pendingMove.submitAt) {
          armPendingMove();
          return;
        }
        if (submitPendingMove(gm, turn, identity)) return;
      }
      cancelPendingMove();
      const player = gm.playerTurn.player;
      const hole = gm.cards.getCardsByUniqueIDs(player.cards || [], true);
      const board = gm.cards.getCardsByUniqueIDs(gm.data?.cardStacks?.community_stack?.cards || [], true);
      const street = gm.stage.getStageType?.(gm.stage.currentStageID);
      const expected = { pre_flop: 0, flop: 3, turn: 4, river: 5 }[street];
      if (street && expected === undefined) {
        diagnostic.textContent = 'Waiting for a betting round.';
        return;
      }
      if (hole.length !== 2 || ![0, 3, 4, 5].includes(board.length) ||
          (expected !== undefined && board.length !== expected)) {
        diagnostic.textContent = 'Waiting for the cards to finish dealing.';
        return;
      }
      const opponents = gm.state.players.filter(p => p !== player && p.playState === 'playing');
      if (!opponents.length || opponents.length > 9) {
        diagnostic.textContent = 'Waiting for an active Hold’em hand with 2–10 players.';
        return;
      }
      const limits = gm.playerTurn.getPlayerTurnBetLimits();
      if (!Object.values(limits).every(Number.isFinite) || limits.min_bet < 0) throw Error('Unsupported bet limits.');
      const snapshot = decisionState(gm, limits);
      const decisionDeadline = clock ? performance.now() + Math.max(0, clock.remaining - sendReserveMS) : Infinity;
      const thinkingStarted = performance.now();
      const { result, decision, position } = planTurn(gm, player, hole, board, opponents, limits, plannedTurn.sizeRoll, decisionDeadline);
      const thinkingElapsed = performance.now() - thinkingStarted;
      if (!enabled || !ready(gm) || key(gm) !== turn) return;
      if (decisionState(gm, gm.playerTurn.getPlayerTurnBetLimits()) !== snapshot) {
        diagnostic.textContent = 'Game state changed. Waiting for a fresh calculation.';
        return;
      }
      const evidence = result.assignments ? result.assignments.toLocaleString() + ' exact hand assignments' :
        result.runouts ? result.runouts.toLocaleString() + ' exact runouts' :
        result.combinations ? result.combinations + ' combos checked' : result.samples + ' simulations';
      status.textContent = decision.preflop && !Number.isFinite(decision.callEV) ?
        decision.type.toUpperCase() + (decision.data.raiseAmount ? ' +' + decision.data.raiseAmount : '') :
        decision.guaranteedRiverCall ? 'CALL · unbeatable river hand · minimum payout covers the call' :
        decision.insufficientEvidence ? decision.type.toUpperCase() + ' · insufficient reliable equity samples' : decision.riverCommitmentBlocked ? 'FOLD · river commitment protection' :
        decision.type.toUpperCase() + (decision.data.raiseAmount ? ' +' + decision.data.raiseAmount : '') + ' · equity ' + (100 * result.value).toFixed(1) + '% · ' + evidence;
      if ((decision.type === 'raise' && decision.data.raiseAmount >= player.stack) ||
          (decision.type === 'call' && limits.min_bet >= player.stack)) status.textContent += ' · all-in ' + decision.type;
      if (result.effectiveSamples < result.samples * 0.70) {
        status.textContent += ' · ' + Math.round(result.effectiveSamples) + ' effective samples';
      }
      const blind = gm.state.gameSettings?.big_blind;
      if (position && blind > 0) status.textContent += ' · ' + position + ' · ' + (player.stack / blind).toFixed(1) + ' BB';
      if (decision.preflop) status.textContent += ' · ' + decision.preflop;
      if (decision.closePreflopCall) status.textContent += decision.callEV > 0
        ? ' · close single-raise call' : ' · implied-odds call';
      if (decision.valueOnly) status.textContent += ' · raise outside value range';

      if (result.priceRatio > 0) status.textContent += ' · large bet';
      if (decision.bigCall) status.textContent += decision.bigCall.decline ?
        ' · too little margin to call' : ' · large call passed';
      if (decision.riverEVValidated && Number.isFinite(decision.rangeLow) && Number.isFinite(decision.rangeHigh)) {
        status.textContent += ' · modeled river EV range ' + Math.round(decision.rangeLow).toLocaleString() +
          ' to ' + Math.round(decision.rangeHigh).toLocaleString() + ' chips';
      }
      if (decision.preflopModel) status.textContent += (decision.flopTurnOpponents === 2 ? ' · three-player' : ' ·') +
        ' preflop action EV compared';
      if (decision.limpModel && !decision.preflop) status.textContent += result.limpResponse.samples
        ? ' · big-blind response from ' + result.limpResponse.samples + ' limps' : ' · modeled big-blind response';
      if (result.preflopReadSamples) status.textContent += ' · preflop read from up to ' + result.preflopReadSamples + ' hands';
      if (result.tightLargeOpen) {
        const { name, openRate, openSamples } = result.tightLargeOpen;
        status.textContent += ' · ' + (name || 'opponent') + ' large raise · ' + Math.round(100 * openRate) +
          '% raise estimate from ' + openSamples + ' unraised spots';
      }
      if (result.historyStreets) status.textContent += result.pricedCalls
        ? ' · earlier calls priced into range' : ' · earlier street bets in range';
      if (result.observedReRaise) status.textContent += ' · preflop re-raises in range';
      if (result.observedReraiseCall) status.textContent += ' · preflop reraise calls in range';
      if (result.observedPostflopReraise) status.textContent += ' · postflop reraises in range';
      if (result.riverPressure) status.textContent += ' · river pressure read from ' + result.riverPressure.samples + ' actions';
      const style = result.relevantStyle;
      const profile = result.namedProfile;
      if (style) status.textContent += ' · ' + style.name + ': ' + style.style + ' on the ' + style.street + ' (' + style.samples + ' hands)';
      else if (profile) status.textContent += ' · ' + profile.name + ': enters ' + Math.round(profile.enters * 100) + '% / raises ' + Math.round(profile.raises * 100) + '% preflop';
      if (result.rangeWeighted) status.textContent += ' · weighted bettor range';
      if (result.posteriorRanges) status.textContent += ' · ' + result.posteriorRanges + ' posterior proposals';
      if (Number.isFinite(result.shortStackPrior)) status.textContent += ' · HU shove prior ' + result.shortStackPrior.toFixed(1) + ' BB';
      if (result.blockerResponse) status.textContent += " · blocker-aware river responses";
      if (result.stackCappedRiver) status.textContent += ' · effective all-in';
      if (result.observedCalls) status.textContent += ' · prior river calls ' + result.observedCalls;
      if (result.raiseCalls) status.textContent += ' · calls facing a river raise ' + result.raiseCalls;
      if (result.calibratedRaise) status.textContent += ' · river raise weighted by shown hands';
      if (result.shownCallReads) status.textContent += ' · callers with showdown history ' + result.shownCallReads;
      if (result.defenseReads) status.textContent += ' · river response reads ' + result.defenseReads;
      if (result.pendingCallCount) status.textContent += ' · modeled ' + result.pendingCallCount +
        (result.pendingCallCount === 1 ? ' pending caller' : ' pending callers');
      const read = result.bluffRates;
      if (result.riverLead) {
        status.textContent += ' · modeled bluffs ' + (100 * read.center).toFixed(1) + '%';
        if (read.betTurn) status.textContent += read.betFlop ? ' · bet all three streets' : ' · bet turn and river';
        if (read.opportunities) status.textContent += ' · ' + read.opportunities + ' river opportunities';
      }
      if (read?.samples) status.textContent += ' · ' + read.spot + ' ' + read.source + ' read from ' + read.samples + ' shown bets';
      else if (read?.size === 'overbet') status.textContent += ' · overbet bluff prior';
      if (result.multiwayReadSamples) status.textContent += ' · multiway read from up to ' + result.multiwayReadSamples + ' shown bets';
      if (decision.repeatLeadSamples) status.textContent += ' · river bettor showed ' + decision.repeatLeadSamples + ' comparable hands';
      if (decision.riverSolved) status.textContent += ' · river solver declined call';
      if (decision.raise) {
        status.textContent += ' · ' + decision.raise.compared + ' sizes compared · modeled EV ' + decision.raise.ev.toFixed(1) + ' chips';
        if (decision.raise.reraiseModeled) status.textContent += ' · reraise response evaluated';
        if (decision.raise.riverCallBranches) status.textContent += ' · call profitable against ' +
          decision.raise.riverCallBranches + ' isolated river reraise range(s)';
        if (decision.raise.protection) status.textContent += ' · small protection bet';
        else if (Number.isFinite(decision.raise.support)) status.textContent +=
          ' · gain excluding folds +' + decision.raise.support.toFixed(1) + ' chips';
        if (decision.raise.mixedSizes > 1) status.textContent += ' · ' + decision.raise.mixedSizes + ' mixed sizes';
      }
      if (decision.flopTurnModel) {
        const players = decision.flopTurnOpponents === 2 ? 'three-player ' : '';
        status.textContent += ' · ' + players + 'flop/turn action EV compared';
      }
      if (decision.wideModel) status.textContent += ' · multiway response EV compared';
      if (decision.threePlayerRiverModel) status.textContent += ' · three-player river action EV compared';
      if (Number.isFinite(decision.checkEV)) status.textContent += ' · modeled check EV ' + decision.checkEV.toFixed(1) + ' chips';
      if (!decision.riverCommitmentBlocked && tableRake(gm)) status.textContent += ' · rake included in EV';
      if (decision.type === 'raise' && limits.min_raise === limits.max_raise) {
        status.textContent += ' · only legal raise size';
      }
      if (limits.min_bet > 0 && !decision.riverCommitmentBlocked && !decision.insufficientEvidence && Number.isFinite(decision.callEV)) {
        status.textContent += result.callPayout === undefined
          ? ' · break-even ' + (decision.odds * 100).toFixed(1) + '%'
          : ' · separate pot payouts';
        status.textContent += ' · call EV ' + decision.callEV.toFixed(1) + ' chips';
        status.textContent += riverCallEvidence(result, decision.odds, limits.min_bet);
      }
      status.textContent += ' · calculation ' + (thinkingElapsed / 1000).toFixed(2) + ' s';
      const available = turnClock(gm);
      const now = performance.now();
      const pot = gm.state.players.reduce((total, player) => total + (player.totalBetsMade || 0), 0);
      const delay = street === 'pre_flop' ? 0 : moveDelay(plannedTurn, now, available, decisionDeadline, pot, blind, opponents.length);
      const review = board.length === 5 ? { hole, board, position, equity: result.value, priorCalls: result.observedCalls } : undefined;
      pendingMove = { turn, state: snapshot, decision, submitAt: now + delay, review };
      if (delay > 0) {
        diagnostic.textContent = 'Paced move queued.';
        armPendingMove();
        return;
      }
      if (!submitPendingMove(gm, turn, identity)) {
        diagnostic.textContent = 'Game state changed. Waiting for a fresh calculation.';
      }
    } catch (error) {
      if (error instanceof InvalidDealtCards) {
        cancelPendingMove();
        diagnostic.textContent = 'Waiting for Poker Patio to sync dealt cards. ' + error.message;
        return;
      }
      cancelPendingMove();
      fault = 'Table automation is stalled.';
      status.textContent = fault + ' ' + String(error.message || error);
      diagnostic.textContent = 'Retrying table automation.';
    } finally {
      recovery.check(exitRequested ? null : fault, grace);
    }
  }
  const sameTable = Boolean(tablePath && session.tablePath === tablePath);
  const tournamentTable = tournamentId &&
    (pagePath === '/tournaments/play/' + tournamentId || params.get('tournament_follow') === tournamentId);
  if (legacyReload) saveSession({ tablePath });
  if (handoff?.enabled ?? (!session.paused && (managedRing || tournamentTable || sameTable || legacyReload || tablePath))) toggle(true);
  let watchedGameRoot;
  const observer = typeof MutationObserver === 'function' ? new MutationObserver(tick) : null;
  function bindGameUi() {
    const root = document.getElementById?.('game_content');
    if (!observer || !root || root === watchedGameRoot) return;
    observer.disconnect();
    watchedGameRoot = root;
    observer.observe(root, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'data-room-status', 'data-game-status', 'data-face-up', 'data-min-bet'],
    });
  }
  function recheckGame() {
    bindGameUi();
    tick();
  }
  function freezeGame() {
    cancelPendingMove();
    cancelEmptyCheck();
    plannedTurn = undefined;
    resetRecovery();
  }
  function resumeGame() {
    resetRecovery();
    recheckGame();
  }
  bindGameUi();
  document.addEventListener('visibilitychange', recheckGame);
  document.addEventListener('resume', resumeGame);
  document.addEventListener('freeze', freezeGame);
  window.addEventListener?.('pageshow', resumeGame);
  window.addEventListener?.('online', resumeGame);
  const timer = setInterval(recheckGame, 750);
  window.patioAutoplay = {
    start: () => setPlaying(true), stop: () => setPlaying(false),
    handoff: () => ({ enabled, lastTurn }),
    destroy() {
      enabled = false;
      freezeGame();
      clearInterval(timer);
      observer?.disconnect();
      document.removeEventListener('keydown', hotkey);
      document.removeEventListener('visibilitychange', recheckGame);
      document.removeEventListener('resume', resumeGame);
      document.removeEventListener('freeze', freezeGame);
      window.removeEventListener?.('pageshow', resumeGame);
      window.removeEventListener?.('online', resumeGame);
      panel.remove();
      delete window.patioAutoplay;
    }
  };
  tick();
})();
