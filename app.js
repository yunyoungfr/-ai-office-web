/*
 * AI 비서실 웹 대시보드
 * - Google 로그인 게이트 (GIS) → 세션 토큰은 sessionStorage에만 보관
 * - 탭 1: 비서실 지시 (25초 폴링, 표시 즉시 ack)
 * - 탭 2: 에이전트 채팅방 (28초 피드 동기화, 말풍선, 정리/되돌리기)
 * 비밀값 없음: 서버 주소와 공개 클라이언트 ID만 config.js에 있습니다.
 */
(() => {
  'use strict';

  const CFG = window.AI_OFFICE_CONFIG || {};
  const RELAY = String(CFG.RELAY_BASE_URL || '').trim().replace(/\/+$/, '');
  const CLIENT_ID = String(CFG.GOOGLE_CLIENT_ID || '').trim();

  const STORE = {
    session: 'aio.session',
    email: 'aio.email',
    tab: 'aio.tab',
    mode: 'aio.mode',
    turns: 'aio.turns',
    target: 'aio.target',
    cutoff: 'aio.cutoff.',
  };

  const POLL_MS = { office: 25000, room: 28000 };
  const TURN_OPTIONS = [4, 6, 8];
  const MEETING_RE = /^\[자동 회의\s+(\d+)\s*\/\s*(\d+)\]\s*([\s\S]*)$/;
  const NAME = { pickle: '피클 AI', duet: '클로드 듀엣' };

  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  const $ = (id) => document.getElementById(id);
  const el = {};

  const state = {
    session: '',
    email: '',
    tab: 'office',
    mode: 'question',
    turns: 4,
    target: 'pickle',
    items: [],
    acked: new Set(),
    cutoff: { office: '', room: '' },
    undo: { room: null },
    timer: null,
    syncing: false,
  };

  /* ------------------------------------------------------------------ utils */
  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function timeLabel(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
  }

  function whoLabel(source) {
    return source === 'pickle' ? NAME.pickle : NAME.duet;
  }

  function whoKind(source) {
    return source === 'pickle' ? 'pickle' : 'duet';
  }

  function parseMeeting(text) {
    const match = MEETING_RE.exec(text || '');
    if (!match) return null;
    const rest = match[3] || '';
    const at = rest.indexOf('\n\n(직전 답변');
    return {
      turn: Number(match[1]),
      max: Number(match[2]),
      topic: (at >= 0 ? rest.slice(0, at) : rest).trim(),
      quoted: at >= 0 ? rest.slice(at).trim() : '',
    };
  }

  function readPrefs() {
    try {
      state.session = sessionStorage.getItem(STORE.session) || '';
      state.email = sessionStorage.getItem(STORE.email) || '';
      state.tab = sessionStorage.getItem(STORE.tab) === 'room' ? 'room' : 'office';
      state.mode = sessionStorage.getItem(STORE.mode) === 'meeting' ? 'meeting' : 'question';
      const turns = Number(sessionStorage.getItem(STORE.turns));
      state.turns = TURN_OPTIONS.includes(turns) ? turns : 4;
      state.target = sessionStorage.getItem(STORE.target) === 'duet' ? 'duet' : 'pickle';
      state.cutoff.office = sessionStorage.getItem(STORE.cutoff + 'office') || '';
      state.cutoff.room = sessionStorage.getItem(STORE.cutoff + 'room') || '';
    } catch (error) {
      /* sessionStorage를 못 쓰는 환경이면 기본값으로 동작합니다. */
    }
  }

  function savePref(key, value) {
    try {
      sessionStorage.setItem(key, String(value));
    } catch (error) {
      /* 무시 */
    }
  }

  /* -------------------------------------------------------------------- API */
  async function api(path, { method = 'GET', body, auth = true } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && state.session) headers.Authorization = `Bearer ${state.session}`;

    let response;
    try {
      response = await fetch(RELAY + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw new ApiError('서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.', 0);
    }

    const raw = await response.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch (error) {
      data = null;
    }

    if (response.status === 401 && auth) {
      logout(true);
      throw new ApiError('세션이 만료되었습니다. 다시 로그인해 주세요.', 401);
    }
    if (!response.ok) {
      let detail = data && (data.detail || data.error);
      if (Array.isArray(detail)) detail = detail[0] && (detail[0].msg || detail[0]);
      if (response.status === 429) detail = '요청이 너무 많습니다. 잠시 뒤 다시 시도해 주세요.';
      throw new ApiError(typeof detail === 'string' ? detail : `오류 ${response.status}`, response.status);
    }
    return data;
  }

  /* ------------------------------------------------------------------ login */
  let googleAttempts = 0;

  function initGoogle() {
    if (!(window.google && window.google.accounts && window.google.accounts.id)) {
      if (googleAttempts++ < 40) {
        window.setTimeout(initGoogle, 250);
      } else {
        showLoginError('Google 로그인 스크립트를 불러오지 못했습니다. 새로고침해 주세요.');
      }
      return;
    }
    window.google.accounts.id.initialize({
      client_id: CLIENT_ID,
      callback: onCredential,
      ux_mode: 'popup',
      auto_select: false,
    });
    window.google.accounts.id.renderButton(el.googleButton, {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      shape: 'pill',
      text: 'signin_with',
      locale: 'ko',
      width: 300,
    });
  }

  function onCredential(credentialResponse) {
    if (!credentialResponse || !credentialResponse.credential) return;
    signIn(credentialResponse.credential);
  }

  async function signIn(idToken) {
    clearLoginError();
    el.googleButton.classList.add('is-busy');
    try {
      const data = await api('/api/auth/google', {
        method: 'POST',
        body: { id_token: idToken },
        auth: false,
      });
      state.session = data.session_token || '';
      state.email = data.email || '';
      savePref(STORE.session, state.session);
      savePref(STORE.email, state.email);
      enterApp();
    } catch (error) {
      showLoginError(error.message || '로그인하지 못했습니다.');
    } finally {
      el.googleButton.classList.remove('is-busy');
    }
  }

  function showLoginError(message) {
    el.loginError.textContent = message;
    el.loginError.hidden = false;
  }

  function clearLoginError() {
    el.loginError.textContent = '';
    el.loginError.hidden = true;
  }

  function enterApp({ restore = false } = {}) {
    el.loginScreen.hidden = true;
    el.appScreen.hidden = false;
    el.who.textContent = state.email ? state.email : '';
    setTab(state.tab, { silent: true });
    syncFeed({ quiet: restore });
    schedulePoll(restore ? POLL_MS[state.tab] : 1200);
  }

  function logout(expired = false) {
    stopPolling();
    state.session = '';
    state.email = '';
    state.items = [];
    state.acked.clear();
    try {
      sessionStorage.removeItem(STORE.session);
      sessionStorage.removeItem(STORE.email);
    } catch (error) {
      /* 무시 */
    }
    el.appScreen.hidden = true;
    el.loginScreen.hidden = false;
    el.officeLog.textContent = '';
    el.roomLog.textContent = '';
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try {
        window.google.accounts.id.disableAutoSelect();
      } catch (error) {
        /* 무시 */
      }
    }
    if (expired) showLoginError('세션이 만료되었습니다. 다시 로그인해 주세요.');
  }

  /* ------------------------------------------------------------------- feed */
  async function syncFeed({ quiet = true } = {}) {
    if (!state.session || state.syncing) return;
    state.syncing = true;
    try {
      const data = await api('/api/agent-chat/feed?limit=200');
      state.items = Array.isArray(data && data.items) ? data.items : [];
      render();
      ackVisible();
    } catch (error) {
      if (error.status !== 401 && !quiet) toast(error.message, true);
    } finally {
      state.syncing = false;
    }
  }

  async function ackVisible() {
    const ids = state.items
      .filter((item) => item.status === 'done' && !item.acked && !state.acked.has(item.id))
      .map((item) => item.id);
    if (!ids.length) return;
    ids.forEach((id) => state.acked.add(id));
    try {
      await api('/api/muse-chat/ack', { method: 'POST', body: { ids } });
    } catch (error) {
      if (error.status !== 401) ids.forEach((id) => state.acked.delete(id));
    }
  }

  function schedulePoll(delay) {
    stopPolling();
    const wait = typeof delay === 'number' ? delay : POLL_MS[state.tab];
    state.timer = window.setTimeout(async () => {
      await syncFeed();
      schedulePoll();
    }, wait);
  }

  function stopPolling() {
    if (state.timer) window.clearTimeout(state.timer);
    state.timer = null;
  }

  /* ----------------------------------------------------------------- render */
  function visibleItems(tab) {
    const cutoff = state.cutoff[tab] || '';
    if (!cutoff) return state.items;
    return state.items.filter((item) => String(item.created_at || '') > cutoff);
  }

  function nearBottom() {
    const main = el.main;
    return main.scrollHeight - main.scrollTop - main.clientHeight < 90;
  }

  function render() {
    const stick = nearBottom();
    renderOffice();
    renderRoom();
    el.roomUndo.disabled = state.undo.room === null;
    if (stick) requestAnimationFrame(() => scrollToBottom(el.main));
  }

  function emptyState(title, hint) {
    const wrap = node('div', 'empty');
    wrap.append(node('p', 'empty-title', title), node('p', 'empty-hint', hint));
    return wrap;
  }

  function renderOffice() {
    const items = visibleItems('office');
    el.officeLog.textContent = '';
    if (!items.length) {
      el.officeLog.append(
        emptyState('아직 지시가 없습니다.', '아래 입력창에 첫 지시를 적어 보내 보세요.')
      );
      return;
    }
    items.forEach((item) => {
      const meeting = parseMeeting(item.message);
      if (meeting) {
        if (meeting.turn === 1) {
          el.officeLog.append(officeTopicCard(meeting, item));
        } else {
          el.officeLog.append(
            node('p', 'relay-line', `🤝 회의 ${meeting.turn}/${meeting.max} · ${whoLabel(item.source)}에게 전달 중`)
          );
        }
      } else {
        el.officeLog.append(
          officeCard({
            kind: 'mine',
            name: '나',
            text: item.message,
            time: timeLabel(item.created_at),
          })
        );
      }
      if (item.status === 'done' && item.reply) {
        el.officeLog.append(
          officeCard({
            kind: whoKind(item.source),
            name: whoLabel(item.source),
            text: item.reply,
            time: timeLabel(item.replied_at),
          })
        );
      } else {
        const pending = node('p', 'pending-line');
        pending.append(node('span', 'pending-dot'), node('span', '', `${whoLabel(item.source)} 답변 대기 중…`));
        el.officeLog.append(pending);
      }
    });
  }

  function officeCard({ kind, name, text, time }) {
    const card = node('article', `card ${kind}`);
    const head = node('div', 'card-head');
    head.append(node('span', 'tag', name));
    if (time) head.append(node('time', 'card-time', time));
    card.append(head, node('p', 'card-text', text));
    return card;
  }

  function officeTopicCard(meeting, item) {
    const card = node('article', 'card topic');
    const head = node('div', 'card-head');
    head.append(node('span', 'tag tag-meeting', `🤝 자동 회의 · ${meeting.max}턴`));
    const time = timeLabel(item.created_at);
    if (time) head.append(node('time', 'card-time', time));
    card.append(head, node('p', 'card-topic', meeting.topic));
    return card;
  }

  function renderRoom() {
    const items = visibleItems('room');
    el.roomLog.textContent = '';
    if (!items.length) {
      el.roomLog.append(
        emptyState('채팅방이 비어 있습니다.', '🤝 자동 회의로 두 AI의 대화를 시작해 보세요.')
      );
      return;
    }
    items.forEach((item) => {
      const meeting = parseMeeting(item.message);
      if (meeting && meeting.turn === 1) {
        el.roomLog.append(meetingTopic(meeting, item));
      } else if (meeting) {
        el.roomLog.append(relayBadge(meeting, item));
      } else {
        el.roomLog.append(
          bubble({ mine: true, text: item.message, time: timeLabel(item.created_at) })
        );
      }

      if (item.status === 'done' && item.reply) {
        el.roomLog.append(
          bubble({
            mine: false,
            kind: whoKind(item.source),
            who: whoLabel(item.source),
            text: item.reply,
            time: timeLabel(item.replied_at),
          })
        );
      } else {
        el.roomLog.append(
          bubble({
            mine: false,
            kind: whoKind(item.source),
            who: whoLabel(item.source),
            typing: true,
          })
        );
      }
    });
  }

  function bubble({ mine, kind, who, text, time, typing = false }) {
    const row = node('div', `msg ${mine ? 'me' : 'them'}${!mine && kind ? ` ${kind}` : ''}`);
    if (!mine) {
      row.append(node('span', `avatar ${kind || ''}`, kind === 'pickle' ? '피' : '듀'));
    }
    const body = node('div', 'bubble-body');
    if (!mine) body.append(node('span', 'bubble-name', who || ''));
    const box = node('div', 'bubble');
    if (typing) {
      box.classList.add('typing');
      for (let i = 0; i < 3; i += 1) box.append(node('span', 'dot'));
    } else {
      box.textContent = text;
    }
    body.append(box);
    if (time) body.append(node('span', 'bubble-time', time));
    row.append(body);
    return row;
  }

  function meetingTopic(meeting, item) {
    const card = node('div', 'meeting-topic');
    card.append(node('span', 'meeting-badge', `🤝 자동 회의 · ${meeting.max}턴`));
    card.append(node('p', 'meeting-title', meeting.topic));
    const time = timeLabel(item.created_at);
    if (time) card.append(node('span', 'meeting-time', time));
    return card;
  }

  function relayBadge(meeting, item) {
    const wrap = node('div', 'relay-wrap');
    const button = node('button', 'relay-badge', `🤝 회의 ${meeting.turn}/${meeting.max} · ${whoLabel(item.source)}에게 전달 중`);
    button.type = 'button';
    wrap.append(button);
    if (meeting.quoted) {
      button.setAttribute('aria-expanded', 'false');
      const quote = node('pre', 'relay-quote', meeting.quoted);
      quote.hidden = true;
      button.addEventListener('click', () => {
        const open = button.getAttribute('aria-expanded') === 'true';
        button.setAttribute('aria-expanded', String(!open));
        quote.hidden = open;
      });
      wrap.append(quote);
    }
    return wrap;
  }

  function scrollToBottom(container) {
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }

  /* -------------------------------------------------------------- ui state */
  function setTab(tab, { silent = false } = {}) {
    state.tab = tab === 'room' ? 'room' : 'office';
    savePref(STORE.tab, state.tab);
    const office = state.tab === 'office';
    el.panelOffice.hidden = !office;
    el.panelRoom.hidden = office;
    el.tabOffice.classList.toggle('is-active', office);
    el.tabRoom.classList.toggle('is-active', !office);
    el.tabOffice.setAttribute('aria-selected', String(office));
    el.tabRoom.setAttribute('aria-selected', String(!office));
    render();
    requestAnimationFrame(() => scrollToBottom(el.main));
    if (!silent && state.session) schedulePoll();
  }

  function setMode(mode) {
    state.mode = mode === 'meeting' ? 'meeting' : 'question';
    savePref(STORE.mode, state.mode);
    const meeting = state.mode === 'meeting';
    Array.from(el.modeToggle.querySelectorAll('button')).forEach((button) => {
      button.classList.toggle('is-active', button.dataset.mode === state.mode);
    });
    el.turnsPicker.hidden = !meeting;
    el.targetSelect.hidden = meeting;
    el.meetingNote.hidden = !meeting;
    el.composerHint.textContent = meeting
      ? `클로드 듀엣이 시작해 피클 AI와 ${state.turns}턴 동안 번갈아 답합니다.`
      : '1회 질문은 선택한 AI가 한 번 답합니다.';
  }

  function setTurns(turns) {
    const value = TURN_OPTIONS.includes(Number(turns)) ? Number(turns) : 4;
    state.turns = value;
    savePref(STORE.turns, value);
    Array.from(el.turnsPicker.querySelectorAll('button')).forEach((button) => {
      button.classList.toggle('is-active', Number(button.dataset.turns) === value);
    });
    if (state.mode === 'meeting') setMode('meeting');
  }

  function setTarget(target) {
    state.target = target === 'duet' ? 'duet' : 'pickle';
    savePref(STORE.target, state.target);
  }

  function applyUiState() {
    el.targetSelect.value = state.target;
    setTurns(state.turns);
    setMode(state.mode);
    setTab(state.tab, { silent: true });
  }

  /* ------------------------------------------------------------------ send */
  function setSending(sending) {
    el.send.disabled = sending;
    el.send.textContent = sending ? '보내는 중…' : '보내기';
  }

  async function send() {
    const text = el.message.value.trim();
    if (!text || !state.session) return;
    const payload =
      state.mode === 'meeting'
        ? { message: text, topic: text, meeting_turns: state.turns }
        : { message: text, target: state.target, meeting_turns: 1 };
    setSending(true);
    try {
      await api('/api/muse-chat/send', { method: 'POST', body: payload });
      el.message.value = '';
      autoGrow();
      if (state.mode === 'meeting' && state.tab === 'office') setTab('room');
      await syncFeed({ quiet: true });
      schedulePoll(3000);
      toast(state.mode === 'meeting' ? `${state.turns}턴 회의를 시작했습니다.` : '지시를 보냈습니다.');
    } catch (error) {
      toast(error.message, true);
    } finally {
      setSending(false);
    }
  }

  function autoGrow() {
    el.message.style.height = 'auto';
    el.message.style.height = `${Math.min(el.message.scrollHeight, 132)}px`;
  }

  /* ------------------------------------------------------- 정리 / 되돌리기 */
  function clearRoom() {
    state.undo.room = state.cutoff.room || '';
    state.cutoff.room = new Date().toISOString();
    savePref(STORE.cutoff + 'room', state.cutoff.room);
    render();
    toast('채팅방을 정리했습니다.');
  }

  function undoRoom() {
    if (state.undo.room === null) return;
    state.cutoff.room = state.undo.room;
    state.undo.room = null;
    if (state.cutoff.room) savePref(STORE.cutoff + 'room', state.cutoff.room);
    else {
      try {
        sessionStorage.removeItem(STORE.cutoff + 'room');
      } catch (error) {
        /* 무시 */
      }
    }
    render();
    toast('정리하기 전으로 되돌렸습니다.');
  }

  /* ----------------------------------------------------------------- toast */
  let toastTimer = null;

  function toast(message, isError = false) {
    el.toast.textContent = message;
    el.toast.classList.toggle('is-error', Boolean(isError));
    if (el.composer) el.toast.style.bottom = `${el.composer.offsetHeight + 12}px`;
    el.toast.hidden = false;
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      el.toast.hidden = true;
    }, 3200);
  }

  /* ------------------------------------------------------------------ bind */
  function cacheElements() {
    el.loginScreen = $('login-screen');
    el.appScreen = $('app-screen');
    el.googleButton = $('google-button');
    el.loginError = $('login-error');
    el.who = $('who');
    el.logout = $('logout');
    el.tabOffice = $('tab-office');
    el.tabRoom = $('tab-room');
    el.panelOffice = $('panel-office');
    el.panelRoom = $('panel-room');
    el.officeLog = $('office-log');
    el.roomLog = $('room-log');
    el.main = $('main');
    el.modeToggle = $('mode-toggle');
    el.turnsPicker = $('turns-picker');
    el.targetSelect = $('target-select');
    el.meetingNote = $('meeting-note');
    el.message = $('message');
    el.send = $('send');
    el.composerHint = $('composer-hint');
    el.roomClear = $('room-clear');
    el.roomUndo = $('room-undo');
    el.toast = $('toast');
    el.composer = $('composer');
  }

  function bindEvents() {
    el.tabOffice.addEventListener('click', () => setTab('office'));
    el.tabRoom.addEventListener('click', () => setTab('room'));
    el.logout.addEventListener('click', () => logout(false));

    el.modeToggle.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-mode]');
      if (button) setMode(button.dataset.mode);
    });
    el.turnsPicker.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-turns]');
      if (button) setTurns(button.dataset.turns);
    });
    el.targetSelect.addEventListener('change', () => setTarget(el.targetSelect.value));

    el.send.addEventListener('click', send);
    el.message.addEventListener('input', autoGrow);
    el.message.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      if (event.isComposing || event.shiftKey) return;
      event.preventDefault();
      send();
    });

    el.roomClear.addEventListener('click', clearRoom);
    el.roomUndo.addEventListener('click', undoRoom);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !state.session) return;
      syncFeed();
      schedulePoll();
    });
  }

  /* ------------------------------------------------------------------ boot */
  function boot() {
    cacheElements();
    readPrefs();
    bindEvents();
    applyUiState();
    if (window.matchMedia('(max-width: 480px)').matches) {
      el.message.placeholder = '지시를 입력하세요';
    }

    if (!RELAY || /YOUR-RELAY/i.test(RELAY)) {
      showLoginError('config.js의 RELAY_BASE_URL을 실제 서버 주소로 바꿔 주세요.');
      return;
    }
    if (!CLIENT_ID || /YOUR_GOOGLE_CLIENT_ID/i.test(CLIENT_ID)) {
      showLoginError('config.js의 GOOGLE_CLIENT_ID를 채워 주세요.');
      return;
    }
    initGoogle();
    if (state.session) enterApp({ restore: true });
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
