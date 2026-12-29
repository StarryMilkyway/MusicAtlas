/* Music Atlas (MusicNotion) — injected into the NetEase Cloud Music client page. v0.9 */
(function () {
  'use strict';
  if (window.__musicnotion && window.__musicnotion.installed) return;

  const VERSION = '1.0.6';
  const BINDING = '__musicnotion_rpc';
  const MASTER_NAME = '全部歌曲 · Music Atlas';
  const OLD_MASTER_NAMES = ['全部歌曲 · MusicNotion'];
  const MASTER_CAP = 10000;
  const REMOVE_CONFIRM_OVER = 5;   // more deletions than this in one sync → ask first
  // Shared Wiki/lyrics limits. The first two levels are for recovery.
  const METADATA_RATES = [
    { limit: 2, gap: 400 }, { limit: 3, gap: 200 },
    { limit: 4, gap: 100 }, { limit: 5, gap: 85 },
    { limit: 6, gap: 70 }, { limit: 7, gap: 60 }, { limit: 8, gap: 50 },
  ];
  const METADATA_STABLE_REQUESTS = 40;
  const METADATA_TIMEOUT = 15000;
  const METADATA_BATCH = 20;       // songs asked for at a time; small enough to follow what you play and open
  const PLAYBACK_LOOKAHEAD = 12;
  const VISIBLE_TRACK_LIMIT = 40;
  const pending = new Map();
  let seq = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const timers = [];
  const cleanups = [];
  let dead = false;

  const api = (window.__musicnotion = {
    installed: true,
    version: VERSION,
    _resolve(msg) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result);
    },
    rpc(method, params) {
      return new Promise((resolve, reject) => {
        if (typeof window[BINDING] !== 'function') { reject(new Error('桥接未连接（Music Atlas 没在运行？）')); return; }
        const id = ++seq;
        // 每日推荐 is kept in the library as playlist -1
        if (params && PSEUDO[params.playlist_id]) params = Object.assign({}, params, { playlist_id: PSEUDO[params.playlist_id].db });
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('桥接超时')); }, 30000);
        pending.set(id, { resolve, reject, timer });
        window[BINDING](JSON.stringify({ id, method, params: params || {} }));
      });
    },
  });
  const rpc = api.rpc;

  // ================================================================ NetEase web API (uses the client's login cookie)
  async function post(path, data, signal) {
    const r = await fetch('https://music.163.com' + path, {
      method: 'POST', credentials: 'include', signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: Object.entries(data || {}).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&'),
    });
    const t = await r.text();
    let j;
    try { j = JSON.parse(t); } catch (e) { /* HTTP errors can return an empty body */ }
    if (!r.ok || !j || j.code !== 200) {
      const detail = j && (j.message || j.msg);
      const error = new Error(`接口错误 ${j?.code || r.status}${detail ? '：' + detail : ''}`);
      error.status = r.status;
      error.apiCode = Number(j?.code);
      error.retryAfter = r.headers.get('Retry-After');
      throw error;
    }
    return j;
  }

  // Several requests at once. After a failure that lane pauses; `max` failures in a row stop the whole run.
  // Returns the error that stopped it, or null.
  async function pool(list, size, max, fn) {
    let i = 0, bad = 0, stop = null;
    const lane = async () => {
      while (i < list.length && !stop && !dead) {
        const x = list[i++];
        try { await fn(x); bad = 0; } catch (e) {
          if (++bad >= max) stop = e; else await sleep(Math.min(8000, 1000 * bad));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(size, list.length) }, lane));
    return stop;
  }

  // ================================================================ NCM adapter (client internals, tested on 3.1.0)
  // song lists that aren't playlists. Each keeps its songs in a different part of the client's store; we read
  // them and, when filtering, put the filtered list back the same way. In the library they live as hidden
  // playlists with negative ids so the usual filters work.
  const userInPath = () => { const m = NCM.path().match(/^\/userDetail\/user\/(\d+)\/(\w+)/); return m ? { uid: m[1], tab: m[2] } : null; };
  const histSnap = {};
  const PSEUDO = {
    daily: {
      db: -1, name: '每日推荐', root: '#page_pc_daily_recommend',
      test: () => !!document.querySelector('#page_pc_daily_recommend'),
      get() { const r = (NCM.store().getState()['page:dailyRecommend'] || {}).result || {}; return Array.isArray(r.records) ? r.records : null; },
      set(list) { const r = (NCM.store().getState()['page:dailyRecommend'] || {}).result || {}; NCM.store().dispatch({ type: 'page:dailyRecommend/updateResult', payload: { records: list, page: r.page } }); },
    },
    history: {
      db: -2, name: '最近播放', root: '#page_pc_recently_play_subpage',
      test: () => !!document.querySelector('#page_pc_recently_play_subpage'),
      get() {
        const h = NCM.store().getState().historyList || {};
        const a = h.tracks || [], b = h.onlineTracks || [];
        if (a === b) return a;   // our filtered list
        if (histSnap._a === a && histSnap._b === b) return histSnap._m;
        const seen = new Set(), m = [];
        for (const t of a.concat(b)) { const id = String(t.id); if (!seen.has(id)) { seen.add(id); m.push(t); } }
        Object.assign(histSnap, { _a: a, _b: b, _m: m });
        return m.length ? m : null;
      },
      set(list, restore) {
        const h = NCM.store().getState().historyList || {};
        if (restore) {
          const s = histSnap.saved; delete histSnap.saved;
          NCM.store().dispatch({ type: 'historyList/onUpdate', payload: s ? { tracks: s.tracks, onlineTracks: s.onlineTracks } : {} });
          NCM.store().dispatch({ type: 'historyList/refresh' });
          return;
        }
        if (!histSnap.saved) histSnap.saved = { tracks: h.tracks, onlineTracks: h.onlineTracks };
        NCM.store().dispatch({ type: 'historyList/onUpdate', payload: { tracks: list, onlineTracks: list } });
      },
    },
    style: {
      db: -5, name: '风格推荐', root: '#page_pc_style_daily_recommend',
      test: () => !!document.querySelector('#page_pc_style_daily_recommend'),
      get() { const l = (NCM.store().getState()['page:styleRecommend'] || {}).trackList; return Array.isArray(l) ? l : null; },
      set(list) { NCM.store().dispatch({ type: 'page:styleRecommend/onUpdate', payload: { trackList: list } }); },
    },
    // 历史日推: one list per date; ver() tells which date is showing
    hisdaily: {
      db: -6, name: '历史日推', root: '#page_pc_his_daily_recommend',
      test: () => !!document.querySelector('#page_pc_his_daily_recommend'),
      ver() { return String((NCM.store().getState()['page:historyRecommend'] || {}).currentIndex || 0); },
      get() { const h = NCM.store().getState()['page:historyRecommend'] || {}, l = (h.trackList || {})[h.currentIndex || 0]; return Array.isArray(l) ? l : null; },
      set(list, restore, ver) {
        const h = NCM.store().getState()['page:historyRecommend'] || {};
        NCM.store().dispatch({ type: 'page:historyRecommend/updateTrackList', payload: { trackList: Object.assign({}, h.trackList, { [ver != null ? ver : (h.currentIndex || 0)]: list }) } });
      },
    },
    // an artist's page (热门歌曲 / 全部歌曲): one list per artist; filters start fresh for each artist
    artist: {
      db: -7, name: '歌手页', root: '#page_pc_artist', resetOnVer: true,
      test: () => !!document.querySelector('#page_pc_artist'),
      ver() { return String((NCM.store().getState()['page:artistDetail'] || {}).id || ''); },
      get() { const d = NCM.store().getState()['page:artistDetail'] || {}, t = (d.artistTracks || {})[d.id]; return t && Array.isArray(t.records) ? t.records.filter(Boolean) : null; },
      set(list, restore, ver) {
        const d = NCM.store().getState()['page:artistDetail'] || {}, id = ver || d.id, t = (d.artistTracks || {})[id] || {};
        NCM.store().dispatch({ type: 'page:artistDetail/onUpdate', payload: { artistTracks: Object.assign({}, d.artistTracks, { [id]: Object.assign({}, t, { records: list }) }) } });
      },
    },
    album: {
      db: -8, name: '专辑页', root: '#page_pc_album', resetOnVer: true,
      test: () => !!document.querySelector('#page_pc_album'),
      ver() { return String((NCM.store().getState()['page:album'] || {}).id || ''); },
      get() { const a = NCM.store().getState()['page:album'] || {}, e = (a.entities || {})[a.id]; return e && Array.isArray(e.tracks) ? e.tracks.filter(Boolean) : null; },
      // the album model's own reducer merges { id, ...fields } into that album's entity
      set(list, restore, ver) { const a = NCM.store().getState()['page:album'] || {}; NCM.store().dispatch({ type: 'page:album/setItem', payload: { id: ver || a.id, tracks: list } }); },
    },
    'rank:week': {
      db: -3, name: '听歌排行 · 最近一周', root: '#page_pc_personalhomepage .list',
      test: () => { const u = userInPath(); return !!u && /week/i.test(u.tab); },
      get() { const u = userInPath(), d = NCM.store().getState()['page:userDetail'] || {}; return ((d.playRecordRankWeekList || {})[u.uid]) || null; },
      set(list) { const u = userInPath(), d = NCM.store().getState()['page:userDetail'] || {}; NCM.store().dispatch({ type: 'page:userDetail/onUpdate', payload: { playRecordRankWeekList: Object.assign({}, d.playRecordRankWeekList, { [u.uid]: list }) } }); },
    },
    'rank:all': {
      db: -4, name: '听歌排行 · 所有时间', root: '#page_pc_personalhomepage .list',
      test: () => { const u = userInPath(); return !!u && /record/i.test(u.tab) && !/week/i.test(u.tab); },
      get() { const u = userInPath(), d = NCM.store().getState()['page:userDetail'] || {}; return ((d.playRecordRankAllList || {})[u.uid]) || null; },
      set(list) { const u = userInPath(), d = NCM.store().getState()['page:userDetail'] || {}; NCM.store().dispatch({ type: 'page:userDetail/onUpdate', payload: { playRecordRankAllList: Object.assign({}, d.playRecordRankAllList, { [u.uid]: list }) } }); },
    },
  };

  const NCM = {
    fiber(el) {
      if (!el) return null;
      const k = Object.keys(el).find((x) => x.startsWith('__reactInternalInstance$') || x.startsWith('__reactFiber$'));
      return k ? el[k] : null;
    },
    findProps(el, test, max = 80) {
      let f = NCM.fiber(el);
      for (let i = 0; f && i < max; i++, f = f.return) {
        const p = f.memoizedProps;
        if (p && typeof p === 'object' && test(p, f)) return p;
      }
      return null;
    },
    _store: null,
    store() {
      if (NCM._store) return NCM._store;
      const starts = [document.querySelector('div.tr'), document.querySelector('[class*="AppScrollContainer"]'), document.body.firstElementChild];
      for (const el of starts) {
        let f = NCM.fiber(el);
        for (let i = 0; f && i < 400; i++, f = f.return) {
          const p = f.memoizedProps;
          const s = p && (p.store || (p.value && p.value.store));
          if (s && s.getState && s.dispatch) { NCM._store = s; return s; }
        }
      }
      return null;
    },
    _history: null,
    history() {
      if (NCM._history && NCM._history.push) return NCM._history;
      const starts = [document.querySelector('[class*="AppScrollContainer"]'), document.querySelector('div.tr'),
                      document.querySelector('#page_pc_songlist'), document.body.firstElementChild];
      for (const el of starts) {
        let f = NCM.fiber(el);
        for (let i = 0; f && i < 300; i++, f = f.return) {
          const sn = f.stateNode;
          const h = (sn && sn.props && sn.props.history) || (f.memoizedProps && f.memoizedProps.history);
          if (h && typeof h.push === 'function') { NCM._history = h; return h; }
        }
      }
      return null;
    },
    path() { const h = NCM.history(); return (h && h.location && h.location.pathname) || ''; },
    // The playlist page currently shown: {id, name, trackIds:[str], isOwn}
    currentPlaylistId() {
      const m = NCM.path().match(/^\/playlist\/(\d+)/);
      if (m) return m[1];
      const start = document.querySelector('#page_pc_songlist_songflow');
      const p = start && NCM.findProps(start, (p) => p.playlist && p.playlist.id != null, 40);
      return p ? String(p.playlist.id) : null;
    },
    // the element holding the list: a playlist page, or one of the other song lists (每日推荐, 最近播放, 听歌排行)
    flow() {
      const f = document.querySelector('#page_pc_songlist_songflow');
      if (f) return f;
      const k = NCM.pseudo();
      if (!k) return null;
      // 历史日推 keeps one table per date tab: use the one on screen
      const vs = [...document.querySelectorAll(PSEUDO[k].root + ' [class*=StyledTableViewer]')];
      const v = vs.find((x) => x.getClientRects().length && x.offsetWidth > 0) || vs[0];
      return v ? v.parentElement : null;
    },
    // which of the non-playlist lists is on screen (its key in PSEUDO), if any
    pseudo() {
      for (const [k, d] of Object.entries(PSEUDO)) {
        try { if (d.test() && document.querySelector(d.root + ' [class*=StyledTableViewer]') && d.get()) return k; } catch (e) { /* not this one */ }
      }
      return null;
    },
    currentPlaylist() {
      const k = NCM.pseudo();
      if (k) {
        const now = PSEUDO[k].get(), orig = Filter.original(k) || now;
        return { id: k, name: PSEUDO[k].name, trackIds: orig.map((t) => String(t.id)), visibleIds: now.map((t) => String(t.id)), isOwn: false, pseudo: true };
      }
      const pid = NCM.currentPlaylistId();
      const s = NCM.store();
      if (pid && s && document.querySelector('#page_pc_songlist_songflow')) {
        const ent = (s.getState()['page:playlist'] || {}).entities || {};
        const e = ent[pid];
        const m = [null, pid];
        if (e && Array.isArray(e.trackIds)) {
          const orig = Filter.original(m[1]) || e.trackIds;
          return { id: m[1], name: e.name, trackIds: orig.map((t) => String(t.id)), visibleIds: e.trackIds.map((t) => String(t.id)),
                   isOwn: String(e.userId) === String(Sync.uid || e.userId), updateTime: e.updateTime };
        }
      }
      return null;
    },
    entity(pid) {
      if (PSEUDO[pid]) { const l = PSEUDO[pid].get(); return l ? { name: PSEUDO[pid].name, trackIds: l } : null; }
      const s = NCM.store();
      return s ? ((s.getState()['page:playlist'] || {}).entities || {})[pid] : null;
    },
    setTrackIds(pid, trackIds) {
      if (PSEUDO[pid]) { PSEUDO[pid].set(trackIds, trackIds === Filter.orig[pid]); return; }
      NCM.store().dispatch({ type: 'page:playlist/setItem', payload: { id: String(pid), trackIds } });
    },
    playback() {
      const state = NCM.store()?.getState();
      const raw = String(state?.playing?.resourceTrackId || '');
      const current = /^\d+$/.test(raw) ? raw : '';
      const queue = state?.playingList?.curPlayingList;
      if (!current || !Array.isArray(queue)) return { current, next: [] };
      const songId = (track) => {
        const id = track?.track?.id ?? track?.trackId ?? track?.song?.id ?? track?.resourceTrackId ?? track?.resourceId ?? track?.id ?? track;
        return /^\d+$/.test(String(id)) ? String(id) : '';
      };
      const index = queue.findIndex((track) => songId(track) === current);
      if (index < 0) return { current, next: [] };
      const entry = queue[index];
      const source = (item) => item?.fromInfo?.originalResourceType === 'playlist'
        ? String(item.fromInfo.sourceData?.id || '') : '';
      const playlistId = source(entry);
      const random = state.playing.playingMode === 'playRandom' && queue.every((item) => Number.isFinite(item?.randomOrder));
      const ordered = random ? queue.slice().sort((a, b) => a.randomOrder - b.randomOrder) : queue;
      const start = random ? ordered.indexOf(entry) : index;
      const next = ordered.slice(start + 1, start + 1 + PLAYBACK_LOOKAHEAD).map(songId).filter(Boolean);
      const listening = playlistId && playlistId !== String(Sync.masterId)
        ? ordered.filter((item) => source(item) === playlistId).slice(0, 2000).map(songId) : [];
      return { current, next, listening };
    },
    // virtualised lists number their rows (data-index); short plain lists (an artist's 热门歌曲) just put them in .tbody
    rows() { return [...new Set(document.querySelectorAll('div.tr[data-index], .tbody div.tr'))]; },
    songIdOfRow(row) {
      try {
        const p = JSON.parse(row.getAttribute('data-log') || '{}').params || {};
        const id = p.s_songId || (p.s_ctype === 'song' ? p.s_cid : null);
        if (id) return String(id);
      } catch (e) { /* fall through */ }
      const s = NCM.songOfRow(row);
      return s ? s.id : null;
    },
    normalize(d) {
      if (!d || d.id == null) return null;
      const artists = Array.isArray(d.artists) ? d.artists : Array.isArray(d.ar) ? d.ar : [];
      const album = d.album || d.al || {};
      return {
        id: String(d.id), name: d.name || null,
        artists: artists.map((a) => a && a.name).filter(Boolean).join(' / ') || null,
        album: album.name || album.albumName || null,
        duration_ms: Number(d.duration || d.dt) || null,
      };
    },
    rawOfRow(row) {
      const p = NCM.findProps(row, (p) => p.data && p.data.id != null && p.data.name != null, 6);
      return p ? p.data : null;
    },
    songOfRow(row) {
      const p = NCM.findProps(row, (p) => p.data && p.data.id != null && p.data.name != null, 6);
      return p ? NCM.normalize(p.data) : null;
    },
    scrollContainer(el) {
      for (let e = el && el.parentElement; e; e = e.parentElement) {
        const oy = getComputedStyle(e).overflowY;
        if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && e.scrollHeight > e.clientHeight + 4) return e;
      }
      return document.querySelector('[class*="AppScrollContainer"]');
    },
  };
  api.NCM = NCM;

  // Share the request budget between library fill, visible rows and play history.
  const MetadataRequests = {
    pending: [], byKey: new Map(), running: 0, startAfter: 0, timer: null,
    channel: new MessageChannel(), wakePending: false,
    level: 2, successes: 0, failures: 0, cooldown: 0,
    get rate() { return METADATA_RATES[this.level]; },

    recordSuccess() {
      if (Date.now() < this.cooldown) return;
      this.failures = 0;
      if (++this.successes >= METADATA_STABLE_REQUESTS) {
        this.successes = 0;
        this.level = Math.min(this.level + 1, METADATA_RATES.length - 1);
      }
    },

    recordFailure(error) {
      this.successes = 0;
      const limited = error.status === 429 || error.apiCode === 429 || /频繁|繁忙/.test(error.message || '');
      if (!limited && [404, 410].some(code => error.status === code || error.apiCode === code)) {
        this.failures = 0;
        return false;
      }
      if (!limited && ++this.failures < 3) return false;
      this.failures = 0;
      this.level = 0;
      const now = Date.now();
      const header = error.retryAfter;
      const delay = /^\d+$/.test(header || '') ? Number(header) * 1000 : Date.parse(header) - now;
      this.cooldown = Math.max(this.cooldown, now + Math.max(delay || 0, 3000));
      this.startAfter = Math.max(this.startAfter, this.cooldown);
      return limited;
    },

    request(kind, id, priority, load) {
      if (dead) return Promise.reject(new Error('面板已停止'));
      const key = `${kind}:${id}`;
      const existing = MetadataRequests.byKey.get(key);
      if (existing) {
        existing.priority = Math.max(existing.priority, priority);
        return existing.promise;
      }
      const job = { key, id: String(id), priority, load, retries: 0 };
      job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      MetadataRequests.byKey.set(key, job);
      MetadataRequests.pending.push(job);
      MetadataRequests.wake();
      return job.promise;
    },

    wake() {
      const q = MetadataRequests;
      if (dead || q.wakePending || q.running >= q.rate.limit || !q.pending.length) return;
      if (q.timer !== null && Date.now() < q.startAfter) return;
      q.wakePending = true;
      q.channel.port2.postMessage(null);
    },

    pump() {
      const q = MetadataRequests;
      if (dead || q.running >= q.rate.limit || !q.pending.length) return;
      const now = Date.now(), wait = q.startAfter - now;
      if (wait > 0) {
        if (q.timer !== null) return;
        // Resume from a message task so Chromium does not chain timers in a hidden window.
        q.timer = setTimeout(() => { q.timer = null; q.wake(); }, wait);
        return;
      }
      const current = String(NCM.store()?.getState()?.playing?.resourceTrackId || '');
      const rank = (job) => job.id === current ? Infinity : job.priority;
      const index = q.pending.reduce((best, job, i) => rank(job) > rank(q.pending[best]) ? i : best, 0);
      const [job] = q.pending.splice(index, 1);
      q.running++;
      // A hidden window's timers fire about once a second: let the starts missed meanwhile catch up, a few at most.
      q.startAfter = Math.max(q.startAfter, now - q.rate.gap * q.rate.limit) + q.rate.gap;
      q.execute(job);
      q.wake();
    },

    async execute(job) {
      const q = MetadataRequests;
      job.controller = new AbortController();
      const timeout = setTimeout(() => job.controller.abort(), METADATA_TIMEOUT);
      let retry = false;
      try {
        const result = await job.load(job.controller.signal);
        q.recordSuccess();
        job.resolve(result);
      } catch (e) {
        retry = !dead && q.recordFailure(e) && job.retries++ === 0;
        if (retry) q.pending.unshift(job);
        else job.reject(e);
      } finally {
        clearTimeout(timeout);
        job.controller = null;
        if (!retry) q.byKey.delete(job.key);
        q.running--;
        q.wake();
      }
    },

    stop() {
      const q = MetadataRequests;
      clearTimeout(q.timer);
      q.timer = null;
      q.channel.port1.close();
      q.channel.port2.close();
      for (const job of q.pending.splice(0)) {
        q.byKey.delete(job.key);
        job.reject(new Error('面板已停止'));
      }
      for (const job of q.byKey.values()) job.controller?.abort();
    },
  };
  MetadataRequests.channel.port1.onmessage = () => {
    MetadataRequests.wakePending = false;
    MetadataRequests.pump();
  };

  // ================================================================ sync engine
  const Sync = {
    get metadataRate() { return { ...MetadataRequests.rate }; },
    uid: null, masterId: null, running: false, stage: '', detail: '', lastAt: null, error: null,
firstSyncPending: true,   // until the first sync has put 全部歌曲 together, nothing else asks for data
    metadata: { running: false },
    wiki: { running: false, done: 0, left: null, error: null },
    memory: { running: false, left: null },

    setStage(stage, detail = '') { Sync.stage = stage; Sync.detail = detail; UI.updateStatus(); },

    async init() {
      try {
        Sync.masterId = await rpc('get_meta', { key: 'master_id' });
        Sync.lastAt = await rpc('get_meta', { key: 'last_sync' });
        Removal.pending = (await rpc('get_meta', { key: 'pending_removals' })) || [];
      } catch (e) { /* bridge offline */ }
      UI.updateStatus();
      Sync.firstSyncPending = !Sync.lastAt;
      const stale = !Sync.lastAt || Date.now() / 1000 - Sync.lastAt > 20 * 60;
      timers.push(setTimeout(() => (stale ? Sync.run() : Sync.runMetadata()), 4000));
      timers.push(setTimeout(() => Sync.runComments(), 8000));
      timers.push(setInterval(() => Sync.runComments(), 3600 * 1000));
      timers.push(setInterval(() => Sync.run(), 30 * 60 * 1000));
      Sync.watchPlaying();
    },

    async run(opts = {}) {
      if (Sync.running || dead) return;
      Sync.running = true; Sync.error = null;
      try {
        Sync.setStage('读取账号');
        // the account rarely changes: ask for its playlists at the same time, and again only if it did
        const lists = (uid) => post('/api/user/playlist', { uid, limit: 1000, offset: 0 });
        const was = Sync.uid, early = was ? lists(was).catch(() => null) : null;
        const acc = await post('/api/nuser/account/get');
        Sync.uid = String(acc.account.id);
        Sync.setStage('读取歌单列表');
        const res = (was === Sync.uid && await early) || await lists(Sync.uid);
        const own = (res.playlist || []).filter((p) => String(p.userId) === Sync.uid);
        // master playlist
        let master = own.find((p) => String(p.id) === String(Sync.masterId)) ||
          own.find((p) => [MASTER_NAME, ...OLD_MASTER_NAMES].includes((p.name || '').replace(/\+/g, ' ')));
        if (!master) {
          Sync.setStage('创建全部歌曲');
          const c = await post('/api/playlist/create', { name: MASTER_NAME, privacy: '10', type: 'NORMAL' });
          master = c.playlist || { id: c.id, name: MASTER_NAME, trackCount: 0 };
        }
        // a different 全部歌曲 than last time (deleted and made again, or a fresh start on kept data): its songs so far
        // say nothing about deletions, so forget the old snapshot — otherwise every song would look removed
        if (String(master.id) !== String(Sync.masterId || '')) await rpc('set_meta', { key: 'master_seen', value: [] });
        Sync.masterId = String(master.id);
        await rpc('set_meta', { key: 'master_id', value: Sync.masterId });
        if (OLD_MASTER_NAMES.includes((master.name || '').replace(/\+/g, ' '))) {   // the project was renamed: rename the list too
          try { await post('/api/playlist/update/name', { id: Sync.masterId, name: MASTER_NAME }); } catch (e) { /* keep the old name */ }
        }

        const sources = own.filter((p) => String(p.id) !== Sync.masterId);
        const known = {};
        for (const p of await rpc('get_playlists')) known[p.id] = p;
        const changed = sources.filter((p) => {
          const k = known[String(p.id)];
          return opts.force || !k || k.update_time !== p.updateTime || k.track_count !== p.trackCount;
        });
        let i = 0;
        const failed = await pool(changed, 3, 1, async (p) => {
          Sync.setStage('同步歌单', `${++i}/${changed.length} ${p.name}`);
          await Sync.syncOne(p.id, { own: 1, special: p.specialType });
        });
        if (failed) throw failed;   // never go on to 全部歌曲 with a playlist missing
        await rpc('prune_playlists', { keep: own.map((p) => String(p.id)) });

        await Sync.syncMaster();   // the songs first; covers, dates and the rest follow in the background

        Sync.firstSyncPending = false;
        Sync.lastAt = Math.floor(Date.now() / 1000);
        await rpc('set_meta', { key: 'last_sync', value: Sync.lastAt });
        Sync.setStage('');
        meta.clear();
        Cols.decorate();
        Sync.runMetadata();
        Sync._retried = false;
      } catch (e) {
        Sync.error = e.message;
        const at = Sync.stage;
        Sync.setStage('');
        console.warn('[MusicNotion] sync failed', e);
        try { await rpc('set_meta', { key: 'last_sync_error', value: { at: Math.floor(Date.now() / 1000), stage: at, msg: String(e.message || e) } }); } catch (x) { /* offline */ }
        // most failures are a dropped request: one quiet retry a few minutes later
        if (!Sync._retried) { Sync._retried = true; timers.push(setTimeout(() => Sync.run(), 3 * 60 * 1000)); }
      } finally {
        Sync.firstSyncPending = false;
        Sync.running = false;
        UI.updateStatus();
      }
    },

    // What 「同步」 leaves for later: wiki facts and lyrics, and meanwhile missing details, covers and album dates.
    async runMetadata() {
      if (dead || Sync.metadata.running) return;
      Sync.metadata.running = true;
      Sync.runWiki();
      try {
        for (const fill of [Sync.fillDetails, Sync.fillCovers, Sync.fillAlbumYears]) {
          if (dead) return;
          try { await fill(); } catch (e) { console.warn('[MusicNotion] metadata paused', e); }
        }
      } finally {
        Sync.metadata.running = false;
        if (!dead) { meta.clear(); Cols.decorate(); UI.updateStatus(); }
      }
    },

    // Which songs to fill in first: playing now, up next, on screen, then the rest of the list being played or open.
    metadataPreference() {
      const { current, next, listening = [] } = NCM.playback();
      const list = NCM.currentPlaylist();
      const flow = NCM.flow();
      const rows = flow ? NCM.rows().filter((row) => flow.contains(row)).slice(0, VISIBLE_TRACK_LIMIT) : [];
      const visible = rows.map(NCM.songIdOfRow).filter(Boolean);
      const listed = list ? list.visibleIds.slice(0, VISIBLE_TRACK_LIMIT) : [];
      const asked = Sync.updating ? Sync.updateIds || [] : [];   // 「更新」 was pressed for this list
      const urgent = [current, ...next, ...(visible.length ? visible : listed)];
      const others = list && String(list.id) !== String(Sync.masterId) ? list.trackIds.slice(0, 2000) : [];
      return [...new Set([...urgent, ...asked, ...listening, ...others].filter(Boolean))].slice(0, 2000);
    },


    // A playlist with only the ids of its songs: about a tenth of the full answer, which repeats every song's details.
    async readList(pid) {
      const pl = (await post('/api/v6/playlist/detail', { id: pid, n: 0, s: 0 })).playlist;
      return (pl.trackIds || []).length < (pl.trackCount || 0) ? Sync.readFull(pid) : pl;
    },
    async readFull(pid) { return (await post('/api/v6/playlist/detail', { id: pid, n: 100000, s: 0 })).playlist; },

    async syncOne(pid, extra = {}) {
      let pl = extra.list || await Sync.readList(pid);
      let songs = (pl.tracks || []).map(NCM.normalize).filter(Boolean);
      if (!songs.length) {
        // songs the library doesn't know yet: read just those (all of the list when there are many, or when some
        // can't be looked up one by one, such as uploads to the cloud disk)
        const all = (pl.trackIds || []).map((t) => String(t.id)), miss = [];
        for (let i = 0; i < all.length; i += 500) miss.push(...(await rpc('missing_info', { ids: all.slice(i, i + 500) })).detail);
        if (miss.length && miss.length <= 400) songs = ((await post('/api/v3/song/detail', { c: JSON.stringify(miss.map((id) => ({ id }))) })).songs || []).map(NCM.normalize).filter(Boolean);
        if (songs.length < miss.length) { pl = await Sync.readFull(pid); songs = (pl.tracks || []).map(NCM.normalize).filter(Boolean); }
      }
      const tids = pl.trackIds || [];
      await rpc('sync_playlist', {
        id: String(pl.id), name: pl.name, song_ids: tids.map((t) => String(t.id)), added_at: tids.map((t) => t.at || null),
        songs, own: extra.own, special: extra.special, update_time: pl.updateTime, is_master: extra.is_master || 0,
      });
      return tids.map((t) => String(t.id));
    },

    mapDetails(songs) {
      return (songs || []).map((s) => ({
        id: String(s.id), name: s.name, artists: (s.ar || []).map((a) => ({ id: a.id, name: a.name })),
        album: { id: s.al && s.al.id, name: s.al && s.al.name, picUrl: s.al && s.al.picUrl }, publish_time: s.publishTime || null, duration_ms: s.dt || null,
      }));
    },

    // Album covers for songs synced before v0.7 (used by the graph and the details panel).
    async fillCovers() {
      if (Sync._covers) return;
      Sync._covers = true;
      try {
        for (let guard = 0; guard < 40 && !dead; guard++) {
          const ids = await rpc('songs_needing', { what: 'cover', limit: 400 });
          if (!ids.length) break;
          const d = await post('/api/v3/song/detail', { c: JSON.stringify(ids.map((id) => ({ id }))) });
          const got = Sync.mapDetails(d.songs);
          const seen = new Set(got.map((x) => x.id));
          for (const id of ids) if (!seen.has(id)) got.push({ id, name: null, artists: [], album: {}, publish_time: null, duration_ms: null });
          await rpc('upsert_song_details', { songs: got });
          await sleep(300);
        }
      } finally { Sync._covers = false; }
    },

    // 「更新」for the list on screen (also run by itself once a day: see autoUpdate)
    async updateHere(here, auto) {
      const n = await rpc('mark_due', { ids: here.trackIds });
      if (here.pseudo) await Filter.ensureSynced(here.id);
      if (!auto) toast(`正在更新「${here.name}」，共 ${n} 首，${Sync.eta(n)}`);
      Sync.updating = here.id;
      Sync.updateIds = here.trackIds.map((t) => (t && t.id != null ? t.id : t)).slice(0, 2000);
      Sync.refreshDetails(here.trackIds.map((t) => (t && t.id != null ? t.id : t)));
      if (!Sync.wiki.running) Sync.runWiki();
    },
    eta(n) { const m = n * 0.18 / 60; return m < 1 ? '不到 1 分钟' : `约需 ${Math.ceil(m)} 分钟`; },
    // opening a list whose last update was yesterday or earlier updates it quietly, without the 更新 button
    async autoUpdate() {
      const here = NCM.currentPlaylist();
      if (Sync.firstSyncPending || !here || !(here.trackIds || []).length) return;
      const tried = Sync._autoTried || (Sync._autoTried = new Set());
      if (tried.has(String(here.id))) return;
      tried.add(String(here.id));
      let t = null;
      try { t = await rpc('get_meta', { key: 'upd:' + here.id }); } catch (e) { return; }
      const today = new Date(); today.setHours(0, 0, 0, 0);
      if (t && t * 1000 >= today.getTime()) return;
      const now = NCM.currentPlaylist();
      if (!now || String(now.id) !== String(here.id) || Sync.updating) return;
      try { await Sync.updateHere(now, true); } catch (e) { /* try again next time */ tried.delete(String(here.id)); }
    },

    // 「更新」: read title / album / release date / length again for these songs, then album dates where still missing
    async refreshDetails(ids) {
      ids = (ids || []).map(String).filter((x) => /^\d+$/.test(x));
      for (let i = 0; i < ids.length && !dead; i += 400) {
        const part = ids.slice(i, i + 400);
        try {
          const d = await post('/api/v3/song/detail', { c: JSON.stringify(part.map((id) => ({ id }))) });
          const got = Sync.mapDetails(d.songs);
          if (got.length) await rpc('upsert_song_details', { songs: got });
        } catch (e) { /* keep what we had */ }
        await sleep(250);
      }
      await Sync.fillAlbumYears();
      meta.clear(); Cols.decorate();
    },

    async fillDetails() {
      for (let guard = 0; guard < 60 && !dead; guard++) {
        const ids = await rpc('songs_needing', { what: 'detail', limit: 400 });
        if (!ids.length) break;
        const d = await post('/api/v3/song/detail', { c: JSON.stringify(ids.map((id) => ({ id }))) });
        const got = Sync.mapDetails(d.songs);
        const seen = new Set(got.map((s) => s.id));
        for (const id of ids) if (!seen.has(id)) got.push({ id, name: null, artists: [], album: {}, publish_time: null, duration_ms: null });
        await rpc('upsert_song_details', { songs: got });
        await sleep(200);
      }
    },

    // Songs whose own release date is missing: take the year from their album.
    async fillAlbumYears() {
      if (Sync._albums) return;
      Sync._albums = true;
      try {
        let guard = 0, done = 0;
        while (guard++ < 50 && !dead) {
          const ids = await rpc('albums_missing_year', { limit: 20 });
          if (!ids.length) break;
          const items = [];
          await pool(ids, 4, Infinity, async (id) => {
            let pt = null;
            try { const a = await post('/api/v1/album/' + id); pt = (a.album && a.album.publishTime) || null; } catch (e) { /* mark as tried */ }
            items.push({ album_id: id, publish_time: pt });
          });
          await rpc('set_album_years', { items });
          done += items.length;
        }
        if (done) { meta.clear(); Cols.decorate(); }
      } finally { Sync._albums = false; }
    },

    // Songs the user deleted from 全部歌曲 since we last looked → delete them from every other playlist too.
    // Compared against our own snapshot (master_seen), not the local copy of the list: that copy also gets
    // refreshed when the list is merely viewed or filtered, which used to hide a deletion so the song came back.
    async checkMasterRemovals(cur) {
      if (!Sync.masterId) return { pending: [] };
      if (!cur) {
        cur = ((await Sync.readList(Sync.masterId)).trackIds || []).map((t) => String(t.id));
      }
      const curSet = new Set(cur);
      let before = await rpc('get_meta', { key: 'master_seen' });
      if (!Array.isArray(before)) before = await rpc('playlist_song_ids', { id: Sync.masterId });
      const removed = before.filter((id) => !curSet.has(String(id))).map(String);
      let pending = (await rpc('get_meta', { key: 'pending_removals' })) || [];
      if (removed.length) {
        if (removed.length > REMOVE_CONFIRM_OVER) {
          pending = [...new Set([...pending, ...removed])];
          await rpc('set_meta', { key: 'pending_removals', value: pending });
          toast(`从全部歌曲中删除了 ${removed.length} 首。数量较多，已暂停联动删除，请在同步菜单中确认`, 6000);
        } else {
          await Removal.propagate(removed, 'auto');
        }
      }
      await rpc('set_meta', { key: 'master_seen', value: cur });
      Removal.pending = pending;
      UI.updateStatus();
      return { pending, curSet, cur };
    },

    // deleting in 全部歌曲 shows up in the store at once: check a moment later instead of waiting for the next sync
    watchMaster() {
      const pl = NCM.currentPlaylist();
      if (!pl || pl.pseudo || String(pl.id) !== String(Sync.masterId) || Filter.applied[pl.id] || Sync.running) return;
      const n = (pl.trackIds || []).length;
      if (Sync._mN != null && n < Sync._mN) {
        clearTimeout(Sync._mT);
        Sync._mT = setTimeout(() => { if (!Sync.running) Sync.checkMasterRemovals().catch(() => {}); }, 2500);
      }
      Sync._mN = n;
    },

    async syncMaster() {
      Sync.setStage('同步全部歌曲');
      const list = await Sync.readList(Sync.masterId);
      const cur = (list.trackIds || []).map((t) => String(t.id));
      const curSet = new Set(cur);

      // 1. songs the user deleted from the master since the last sync → delete them everywhere
      const { pending } = await Sync.checkMasterRemovals(cur);

      // 2. make the master equal to the union of the source playlists (pending deletions stay out)
      let union = await rpc('master_union', { master_id: Sync.masterId });
      const hold = new Set(pending);
      union = union.filter((id) => !hold.has(id) || curSet.has(id));
      if (union.length > MASTER_CAP) {
        toast(`共 ${union.length} 首，超出单个歌单一万首的上限，全部歌曲仅保留最近加入的一万首`, 6000);
        union = union.slice(0, MASTER_CAP);
      }
      const want = new Set(union);
      const toAdd = union.filter((id) => !curSet.has(id));
      const toDel = cur.filter((id) => !want.has(id));
      const addOrder = toAdd.slice().reverse();   // oldest first so the newest end up on top
      for (let i = 0; i < addOrder.length; i += 400) {
        Sync.setStage('同步全部歌曲', `添加 ${Math.min(i + 400, addOrder.length)}/${addOrder.length}`);
        await post('/api/playlist/manipulate/tracks', { op: 'add', pid: Sync.masterId, trackIds: JSON.stringify(addOrder.slice(i, i + 400)), imme: 'true' });
        await sleep(400);
      }
      for (let i = 0; i < toDel.length; i += 400) {
        Sync.setStage('同步全部歌曲', `移除 ${Math.min(i + 400, toDel.length)}/${toDel.length}`);
        await post('/api/playlist/manipulate/tracks', { op: 'del', pid: Sync.masterId, trackIds: JSON.stringify(toDel.slice(i, i + 400)), imme: 'true' });
        await sleep(400);
      }
      const moved = toAdd.length || toDel.length;
      if (moved) await sleep(800);
      await Sync.syncOne(Sync.masterId, { own: 1, is_master: 1, list: moved ? null : list });   // unchanged: what we just read still holds
      await rpc('set_meta', { key: 'master_seen', value: union });   // what 全部歌曲 holds now
      if (toAdd.length || toDel.length) toast(`全部歌曲已更新：新增 ${toAdd.length}，移除 ${toDel.length}`);
      UI.updateStatus();
    },

    async fetchLyric(id, priority = 0) {
      const j = await MetadataRequests.request('lyric', id, priority,
        (signal) => post('/api/song/lyric', { id, lv: -1, tv: -1, kv: -1 }, signal));
      const clean = (txt) => (txt || '').split('\n').map((ln) => {
        ln = ln.trim();
        if (!ln) return '';
        if (ln[0] === '{') {   // credit lines in JSON form
          try { return (JSON.parse(ln).c || []).map((x) => x.tx).join(''); } catch (e) { return ''; }
        }
        return ln.replace(/\[[^\]]*\]/g, '').trim();
      }).filter((ln) => ln && !/^(作词|作曲|编曲|制作人|混音|母带|录音|和声|吉他|贝斯|鼓|弦乐|监制|出品|发行|OP|SP|词|曲)\s*[:：]/i.test(ln));
      const lines = [...new Set([...clean(j.lrc && j.lrc.lyric), ...clean(j.tlyric && j.tlyric.lyric)])];
      return { id: String(id), text: lines.join('\n') };
    },

    // The song doesn't exist (any more): there is nothing to wait for. Any other failure may pass.
    gone(e) { return [404, 410].some((c) => e && (e.status === c || e.apiCode === c)); },

    // Wiki facts (language, BPM, genre…) and lyrics, a few songs at a time, in the background.
    // A song that can't be read is never stored as read: it is skipped after two tries and asked for again next time.
    async runWiki() {
      if (Sync.wiki.running || Sync.firstSyncPending || dead) return;
      Sync.wiki.running = true;
      Sync.wiki.error = null;
      const failed = { wiki: new Map(), lyric: new Map() };
      let lost = 0;   // batches in a row in which nothing could be read
      try {
        while (!dead) {
          const prefer = Sync.metadataPreference();
          const rank = new Map(prefer.map((id, i) => [id, prefer.length - i]));
          const need = async (what, kind, n) => (n <= 0 ? [] :
            (await rpc('songs_needing', { what, limit: n + failed[kind].size, prefer })).filter((id) => (failed[kind].get(id) || 0) < 2).slice(0, n));
          const wids = await need('wiki', 'wiki', METADATA_BATCH);
          const sids = await need('similar', 'wiki', METADATA_BATCH - wids.length);
          const wiki = new Set([...wids, ...sids]), lyric = new Set(await need('lyric', 'lyric', METADATA_BATCH));
          if ((!wiki.size && !lyric.size) || dead) break;
          const items = [], lyrics = [];
          let error = null;
          const read = async (kind, id) => {
            const out = kind === 'wiki' ? items : lyrics;
            try { out.push(await (kind === 'wiki' ? Sync.fetchWiki : Sync.fetchLyric)(id, rank.get(id) || 0)); } catch (e) {
              if (Sync.gone(e)) out.push(kind === 'wiki' ? { id, similar: [] } : { id, text: '' });
              else { error = e; failed[kind].set(id, (failed[kind].get(id) || 0) + 1); }
            }
          };
          await Promise.all([...new Set([...wiki, ...lyric])].flatMap((id) => [wiki.has(id) && read('wiki', id), lyric.has(id) && read('lyric', id)]));
          if (dead) break;
          if (items.length) await rpc('set_wiki', { items });
          if (lyrics.length) await rpc('set_lyrics', { items: lyrics });
          lost = items.length || lyrics.length ? 0 : lost + 1;
          if (lost >= 2 && failed.wiki.size + failed.lyric.size >= 8) throw error;   // not one odd song: the network is down
          Sync.wiki.done += items.length;
          for (const it of items) meta.delete(String(it.id));
          Cols.decorate();
          const st = await rpc('stats');
          Sync.wiki.left = Math.max(0, st.library - st.with_wiki) + Math.max(0, st.library - st.with_lyrics) + Math.max(0, st.library - (st.with_similar || 0));
          UI.updateStatus();
        }
        Sync.wiki.left = 0;
      } catch (e) {
        if (!dead) Sync.wiki.error = e.message;
        console.warn('[MusicNotion] wiki stopped', e);
      } finally {
        Sync.wiki.running = false;
        UI.updateStatus();
        if (!dead) { Sync.runComments(); Sync.runMemory(); }
      }
    },

    // songs on screen that aren't in your own playlists (每日推荐, other people's playlists…): fetch their
    // details, language / BPM / genre and comment count too, so the columns aren't empty. Ratings and notes
    // you give them are kept by song id and show up again wherever the song appears.
    _tried: new Set(), _visFailed: new Map(),
    async fillVisible(pairs) {
      if (dead || Sync.firstSyncPending || Sync._vis) return;
      const fresh = pairs.filter(([row, id]) => row.isConnected && !Sync._tried.has(id));
      if (!fresh.length) return;
      Sync._vis = true;
      try {
        const want = await rpc('missing_info', { ids: [...new Set(fresh.map(([, id]) => id))] });
        for (const [, id] of fresh) Sync._tried.add(id);
        const rowOf = new Map(fresh.map(([row, id]) => [id, row]));
        const details = want.detail.map((id) => {
          const d = rowOf.get(id) && NCM.rawOfRow(rowOf.get(id));
          if (!d) return null;
          const ar = d.ar || d.artists || [], al = d.al || d.album || {};
          return { id, name: d.name, artists: ar.map((a) => ({ id: a.id, name: a.name })), album: { id: al.id, name: al.name, picUrl: al.picUrl },
                   publish_time: Number(d.publishTime) || null, duration_ms: Number(d.dt || d.duration) || null };
        }).filter(Boolean);
        if (details.length) await rpc('upsert_song_details', { songs: details });
        if (want.comments.length) {
          const j = await post('/api/resource/commentInfo/list', { resourceType: 4, resourceIds: JSON.stringify(want.comments) });
          const got = new Map(((j && j.data) || []).map((x) => [String(x.resourceId), x.commentCount]));
          await rpc('set_comments', { items: want.comments.map((id) => ({ id, count: got.has(id) ? got.get(id) : null })) });
        }
        for (const id of [...want.detail, ...want.comments]) meta.delete(id);
        if (details.length || want.comments.length) await Cols.decorateOnly();
        for (let i = 0; i < want.wiki.length && !dead; i += 8) {
          const items = [];
          await Promise.all(want.wiki.slice(i, i + 8).map(async (id) => {
            try { items.push(await Sync.fetchWiki(id, 2001)); } catch (e) {
              if (Sync.gone(e)) { items.push({ id, similar: [] }); return; }
              const n = (Sync._visFailed.get(id) || 0) + 1;
              Sync._visFailed.set(id, n);
              if (n < 2) Sync._tried.delete(id);   // once more when the list is drawn again
            }
          }));
          if (dead) return;
          if (!items.length) continue;
          await rpc('set_wiki', { items });
          for (const it of items) meta.delete(String(it.id));
          await Cols.decorateOnly();
        }
      } catch (e) {
        console.warn('[MusicNotion] visible songs', e);
      } finally { Sync._vis = false; }
    },

    // 评论数: the comment-info API answers ~200 songs per request, so the whole library takes a few seconds; refreshed about daily
    async runComments() {
      if (Sync._comments || Sync.firstSyncPending || dead) return;
      Sync._comments = true;
      try {
        const ids = await rpc('songs_needing', { what: 'comments', limit: 20000 });
        const parts = [];
        for (let i = 0; i < ids.length; i += 200) parts.push(ids.slice(i, i + 200).map(String));
        const stop = await pool(parts, 3, 3, async (part) => {
          const j = await post('/api/resource/commentInfo/list', { resourceType: 4, resourceIds: JSON.stringify(part) });
          const got = new Map(((j && j.data) || []).map((x) => [String(x.resourceId), x.commentCount]));
          await rpc('set_comments', { items: part.map((id) => ({ id, count: got.has(id) ? got.get(id) : null })) });
          for (const id of part) meta.delete(id);
        });
        if (stop) throw stop;
        if (ids.length) Cols.decorate();
      } catch (e) {
        console.warn('[MusicNotion] comment counts paused', e);
      } finally { Sync._comments = false; }
    },

    // 第一次听 / 播放次数 change as you listen: refresh songs that were just played, songs not listened to yet (daily)
    // and everything else (weekly). Same request as the wiki, so tags/BPM stay current too.
    async runMemory() {
      if (Sync.memory.running || Sync.firstSyncPending || dead || Sync.wiki.running) return;
      Sync.memory.running = true;
      try {
        // the full round (first listen / play counts / tags for the library) runs once a day, or when 「更新」 asks;
        // otherwise only the songs just played are refreshed
        const day0 = new Date(); day0.setHours(0, 0, 0, 0);
        let last = 0;
        try { last = Number(await rpc('get_meta', { key: 'memory_last' })) || 0; } catch (e) { /* first run */ }
        let full = last * 1000 < day0.getTime();
        const failed = new Map();   // songs that can't be read: left alone after two tries
        let lost = 0;
        while (!dead) {
          // 「更新」 asked for one list: its songs (and those just played) go first, the rest of the daily round after
          const upd = Sync.updating;
          const all = await rpc('songs_needing', { what: full && !upd ? 'memory' : 'played', limit: 20000, prefer: upd ? Sync.updateIds : Sync.metadataPreference() });
          const due = all.filter((id) => (failed.get(id) || 0) < 2);
          Sync.memory.left = due.length;
          UI.updateStatus();
          if (!due.length) {
            if (upd) { await Sync.updateDone(upd); continue; }
            if (full) { full = false; try { await rpc('set_meta', { key: 'memory_last', value: Math.floor(Date.now() / 1000) }); } catch (e) { /* ignore */ } continue; }
            break;
          }
          const items = [];
          let error = null;
          await Promise.all(due.slice(0, METADATA_BATCH * 2).map(async (id) => {
            try { items.push(await Sync.fetchWiki(id)); } catch (e) { error = e; failed.set(id, (failed.get(id) || 0) + 1); }
          }));
          if (dead) break;
          if (items.length) await rpc('set_wiki', { items });
          for (const it of items) meta.delete(String(it.id));
          Cols.decorate();
          lost = items.length ? 0 : lost + 1;
          if (lost >= 2 && failed.size >= 8) throw error;
        }
        Sync.memory.left = 0;
      } catch (e) {
        console.warn('[MusicNotion] play-history refresh paused', e);
        if (Sync.updating && !dead) { Sync.updating = null; toast('更新没有完成，可能是网络不稳定。已更新的部分会保留，稍后可以再点一次', 5000); }
      } finally {
        Sync.memory.running = false;
        UI.updateStatus();
      }
    },
    // the songs of 「更新」 are done: comment counts too, then work out the graph so opening it is quick
    async updateDone(pid) {
      while (Sync.wiki.running && !dead) await sleep(500);   // new songs may still be on their way
      await Sync.runComments();
      if (Sync.updating === pid) Sync.updating = null;
      try { await rpc('set_meta', { key: 'upd:' + pid, value: Math.floor(Date.now() / 1000) }); } catch (e) { /* ignore */ }
      Graph.refreshLinks().then(() => UI.checkFresh());
      UI.checkFresh();
      toast('更新完成');
    },
    // notice which song is playing; a few minutes after it changes, refresh the songs that were played
    watchPlaying() {
      let last = null;
      const played = new Set();
      timers.push(setInterval(() => {
        if (dead) return;
        let cur = null;
        try { const st = NCM.store().getState(); cur = st.playing && st.playing.resourceTrackId ? String(st.playing.resourceTrackId) : null; } catch (e) { return; }
        if (cur && cur !== last) {
          if (last) played.add(last);
          played.add(cur);
          last = cur;
          clearTimeout(Sync._memT);
          Sync._memT = setTimeout(async () => {
            const ids = [...played]; played.clear();
            try { await rpc('mark_played', { ids }); } catch (e) { return; }
            Sync.runMemory();
          }, 3 * 60 * 1000);
        }
      }, 15000));
    },

    async fetchWiki(id, priority = 0) {
      const w = await MetadataRequests.request('wiki', id, priority,
        (signal) => post('/api/song/play/about/block/page', { songId: id }, signal));
      const out = { id: String(id), genres: [], rectags: [], language: null, bpm: null, first_listen: null, play_count: null, similar: [] };
      for (const b of (w.data && w.data.blocks) || []) {
        if (b.code === 'SONG_PLAY_ABOUT_SONG_BASIC') {
          for (const c of b.creatives || []) {
            const texts = ((c.uiElement && c.uiElement.textLinks) || []).map((t) => t.text).filter(Boolean);
            const titles = (c.resources || []).map((r) => r.uiElement && r.uiElement.mainTitle && r.uiElement.mainTitle.title).filter(Boolean);
            if (c.creativeType === 'songTag') out.genres = titles;
            else if (c.creativeType === 'songBizTag') out.rectags = titles;
            else if (c.creativeType === 'language') out.language = texts[0] || null;
            else if (c.creativeType === 'bpm') out.bpm = texts[0] || null;
          }
        } else if (b.code === 'SONG_PLAY_ABOUT_SIMILAR_SONG') {
          out.similar = (b.creatives || []).flatMap((c) => (c.resources || []).filter((r) => r.resourceType === 'SONG' && r.resourceId).map((r) => String(r.resourceId)));
        } else if (b.code === 'SONG_PLAY_ABOUT_MUSIC_MEMORY') {
          for (const c of b.creatives || []) for (const r of c.resources || []) {
            const ext = r.resourceExt || {};
            if (r.resourceType === 'FIRST_LISTEN' && ext.musicFirstListenDto) out.first_listen = Number(ext.musicFirstListenDto.timestamp) || null;
            if (r.resourceType === 'TOTAL_PLAY' && ext.musicTotalPlayDto) out.play_count = ext.musicTotalPlayDto.playCount;
          }
        }
      }
      return out;
    },
  };
  api.Sync = Sync;


  // ================================================================ deletions made in the master playlist
  const Removal = {
    pending: [],

    async removeFromPlaylist(pl, ids) {
      try {
        await post('/api/playlist/manipulate/tracks', { op: 'del', pid: pl.playlist_id, trackIds: JSON.stringify(ids), imme: 'true' });
      } catch (e) {
        if (Number(pl.special) !== 5) throw e;
        for (const id of ids) {   // "喜欢的音乐": un-like instead
          await post('/api/radio/like', { alg: 'itembased', trackId: id, like: 'false', time: '3' });
          await sleep(200);
        }
      }
    },

    // Delete these songs from every one of the user's own playlists that contains them.
    async propagate(ids, how) {
      const where = await rpc('source_playlists_of', { ids, master_id: Sync.masterId });
      const names = await rpc('song_names', { ids });
      const byPl = new Map();
      for (const id of ids) for (const pl of where[id] || []) {
        if (!byPl.has(pl.playlist_id)) byPl.set(pl.playlist_id, { pl, ids: [] });
        byPl.get(pl.playlist_id).ids.push(id);
      }
      const done = [];
      for (const { pl, ids: pids } of byPl.values()) {
        Sync.setStage('从歌单中删除', pl.name);
        try {
          await Removal.removeFromPlaylist(pl, pids);
          done.push({ playlist_id: pl.playlist_id, name: pl.name, special: pl.special, ids: pids });
        } catch (e) { toast(`从「${pl.name}」删除失败：${e.message}`, 5000); }
        await sleep(300);
      }
      for (const x of done) { try { await Sync.syncOne(x.playlist_id, { own: 1, special: x.special }); } catch (e) { /* next sync */ } await sleep(150); }
      if (done.length) {
        const log = (await rpc('get_meta', { key: 'removal_log' })) || [];
        log.unshift({ at: Math.floor(Date.now() / 1000), how, songs: ids.map((id) => ({ id, name: (names[id] || {}).name || id, artists: (names[id] || {}).artists })), playlists: done });
        await rpc('set_meta', { key: 'removal_log', value: log.slice(0, 30) });
        const songsTxt = ids.length === 1 ? `「${(names[ids[0]] || {}).name || ids[0]}」` : `${ids.length} 首歌`;
        toast(`已把${songsTxt}从 ${done.map((x) => '「' + x.name + '」').join('、')} 中删除。可在同步菜单里撤销`, 6000);
      }
      return done;
    },

    async confirmPending() {
      const ids = Removal.pending.slice();
      if (!ids.length) return;
      await Removal.propagate(ids, 'confirmed');
      Removal.pending = [];
      await rpc('set_meta', { key: 'pending_removals', value: [] });
      UI.updateStatus();
    },

    async restorePending() {
      const ids = Removal.pending.slice();
      if (!ids.length) return;
      Removal.pending = [];
      await rpc('set_meta', { key: 'pending_removals', value: [] });
      await post('/api/playlist/manipulate/tracks', { op: 'add', pid: Sync.masterId, trackIds: JSON.stringify(ids), imme: 'true' });
      await Sync.syncOne(Sync.masterId, { own: 1, is_master: 1 });
      const seen = (await rpc('get_meta', { key: 'master_seen' })) || [];
      await rpc('set_meta', { key: 'master_seen', value: [...new Set([...ids, ...seen])] });
      toast(`已将 ${ids.length} 首放回全部歌曲`);
      UI.updateStatus();
    },

    async undo(index) {
      const log = (await rpc('get_meta', { key: 'removal_log' })) || [];
      const entry = log[index];
      if (!entry || entry.undone) return;
      for (const x of entry.playlists) {
        if (Number(x.special) === 5) {
          for (const id of x.ids) { await post('/api/radio/like', { alg: 'itembased', trackId: id, like: 'true', time: '3' }); await sleep(200); }
        } else {
          await post('/api/playlist/manipulate/tracks', { op: 'add', pid: x.playlist_id, trackIds: JSON.stringify(x.ids), imme: 'true' });
        }
        await sleep(300);
        try { await Sync.syncOne(x.playlist_id, { own: 1, special: x.special }); } catch (e) { /* next sync */ }
      }
      entry.undone = Math.floor(Date.now() / 1000);
      await rpc('set_meta', { key: 'removal_log', value: log });
      toast('已撤销。歌曲回到原歌单顶部，全部歌曲将在下次同步时补回');
      Sync.run();
    },
  };
  api.Removal = Removal;

  // ================================================================ filtering the native list
  const FIELDS = {
    tag:      { label: '我的标签', kind: 'list' },
    artist:   { label: '歌手', kind: 'list' },
    language: { label: '语种', kind: 'list' },
    genre:    { label: '曲风', kind: 'list' },
    rectag:   { label: '推荐标签', kind: 'list' },
    year:     { label: '发行日期', kind: 'range' },
    bpm:      { label: 'BPM', kind: 'range' },
    first_listen: { label: '第一次听', kind: 'range' },
    fav: { get label() { return favLabel(); }, kind: 'range' },
    play_count:   { label: '播放次数', kind: 'range' },
    comment_count: { label: '评论数', kind: 'range' },
    album:    { label: '专辑', kind: 'list' },
    duration: { label: '时长', kind: 'range' },
    liked:    { label: '喜欢', kind: 'liked' },
    rating:   { label: '评分', kind: 'rating' },
    note:     { label: '备注', kind: 'note' },
    playlist: { label: '所在歌单', kind: 'list' },
    relation: { label: '关联歌曲', kind: 'relation' },
    lyric:    { label: '歌词', kind: 'text', hint: '歌词关键词' },
    text:     { label: '关键词', kind: 'text', hint: '歌名、歌手、专辑、备注' },
  };
  FIELDS.auto = { label: '自动关联', kind: 'auto' };
  FIELDS.ids = { label: '图谱', kind: 'ids' };
  const AUTO_LABEL = { similar: '网易云相似', lyrics: '歌词相近', feel: '听感相近', artist: '同歌手', album: '同专辑' };
  const EDGE_STYLE = {
    manual:  { color: '#5f6b85', dash: [], w: 1.8, label: '我的关联' },
    similar: { color: '#8b7fc7', dash: [], w: 1.4, label: '网易云相似' },
    lyrics:  { color: '#d9a05b', dash: [], w: 1.6, label: '歌词相近' },
    feel:    { color: '#e08a72', dash: [], w: 1.2, label: '听感相近' },
    artist:  { color: '#2383e2', dash: [], w: 1.0, label: '同歌手' },
    album:   { color: '#0f7b6c', dash: [], w: 1.0, label: '同专辑' },
  };
  const PROP_COLORS = ['#4f9d84', '#d99a3e', '#4f86c6', '#c46c9c', '#7f9f52', '#9a86c2'];
  const edgeStyle = (k) => {
    if (EDGE_STYLE[k]) return EDGE_STYLE[k];
    if (String(k).startsWith('prop:')) {
      const p = Props.get(k.slice(5)); const i = Props.list.indexOf(p);
      return { color: PROP_COLORS[(i < 0 ? 0 : i) % PROP_COLORS.length], dash: [], w: 1.8, label: p ? p.name : '关联属性' };
    }
    if (String(k).startsWith('attr:')) return { color: 'rgba(40,50,72,.25)', dash: [], w: 0.8, label: '属性' };
    return { color: '#999', dash: [], w: 1, label: k };
  };
  const FIELD_ICON = { tag: '#', rating: '★', note: '¶', relation: '⇄', artist: '♪', language: '文', genre: '◐', rectag: '◇',
    year: '◫', bpm: '♩', first_listen: '◷', fav: '♡', play_count: '▷', comment_count: '✎', album: '◉', duration: '◔', liked: '♥', playlist: '≡', lyric: '❝', text: '⌕', auto: '✦' };
  const FIELD_GROUPS = [
    ['', ['rating', 'liked', 'note', '@props']],
    ['', ['artist', 'album', 'language', 'genre', 'rectag', 'year', 'duration', 'bpm', 'first_listen', 'fav', 'play_count', 'comment_count', 'playlist']],
  ];
  // Built-in field or a custom property ('prop:<id>')
  function F(key) {
    if (FIELDS[key]) return FIELDS[key];
    if (String(key).startsWith('prop:')) {
      const p = Props.get(key.slice(5));
      if (!p) return { label: '（已删除的属性）', kind: 'none' };
      return { label: p.name, kind: p.type === 'tags' ? 'list' : p.type === 'relation' ? 'relation' : 'range', prop: p,
               icon: p.type === 'tags' ? '#' : p.type === 'relation' ? '⇄' : ['date', 'year'].includes(p.type) ? '◫' : '№' };
    }
    return { label: key, kind: 'none' };
  }
  const iconOf = (k) => (F(k).icon || FIELD_ICON[k] || '•');
  const SORTS = { '': '默认顺序', name: '歌名', artist: '歌手', year: '发行日期', language: '语种', bpm: 'BPM', genre: '曲风', rectag: '推荐标签',
                  rating: '评分', first_listen: '第一次听', play_count: '播放次数', comment_count: '评论数', album: '专辑', duration: '时长', liked: '喜欢',
                  get fav() { return favLabel(); } };
  const ARROW = (dir) => (dir === 'desc' ? '↓' : '↑');

  const Filter = {
    state: {},      // pid -> {conds:[{field,op,values,labels}], sort:{field,dir}|null}
    orig: {},       // pid -> original trackIds objects
    applied: {},    // pid -> trackIds array we dispatched
    original(pid) { return Filter.orig[pid] || null; },
    get(pid) { return Filter.state[pid] || (Filter.state[pid] = { conds: [], sort: null }); },
    active(pid) { const s = Filter.state[pid]; return !!(s && (s.conds.length || (s.sort && s.sort.field) || Filter.q(pid))); },
    // the search box: {mode: 'title'|'lyric'|'note', text}
    q(pid) { const s = Filter.state[pid]; return s && s.q && String(s.q.text || '').trim() ? s.q : null; },
    // keyword whose lyric lines to show under titles (search box in 歌词 mode, or an older 歌词 condition)
    lyricQ(pid) {
      const q = Filter.q(pid); if (q && q.mode === 'lyric') return String(q.text).trim();
      const c = (Filter.get(pid).conds || []).find((x) => x.field === 'lyric' && x.values && x.values[0]);
      return c ? String(c.values[0]).trim() : '';
    },
    // a list condition: values = 包含（任一）, excl = 排除（全部不含）; older conditions used op 'not_in' instead
    norm(c) {
      if (c && c.op === 'not_in' && F(c.field).kind === 'list') { c.excl = c.values; c.exclLabels = c.labels; c.values = []; c.labels = []; c.op = 'in'; }
      if (c) { c.excl = c.excl || []; c.exclLabels = c.exclLabels || []; }
      return c;
    },
    wire(c) { return { field: c.field, op: c.op, values: c.values, excl: c.excl && c.excl.length ? c.excl : undefined }; },
    chipText(c) {
      const inc = (c.labels || []).join('、'), exc = (c.exclLabels || []).join('、');
      if (c.op === 'not_in') return ' 不含 ' + inc;
      return (inc ? '：' + inc : '') + (exc ? (inc ? ' · ' : ' ') + '不含 ' + exc : '');
    },
    hasLabel(c) { return (c.labels && c.labels.length) || (c.exclLabels && c.exclLabels.length); },

    async ensureSynced(pid) {
      if (PSEUDO[pid]) {
        // keep these lists as hidden playlists (negative ids) so filters, counts and histograms work on them
        const recs = Filter.orig[pid] || (NCM.entity(pid) || {}).trackIds || [];
        const ids = recs.map((t) => String(t.id));
        const key = pid + ':' + ids.join(',');
        if ((Filter._syncedP || (Filter._syncedP = {}))[pid] === key) return;
        const want = await rpc('missing_info', { ids });
        const need = new Set(want.detail);
        const details = recs.filter((d) => need.has(String(d.id))).map((d) => {
          const ar = d.ar || d.artists || [], al = d.al || d.album || {};
          return { id: String(d.id), name: d.name, artists: ar.map((a) => ({ id: a.id, name: a.name })), album: { id: al.id, name: al.name, picUrl: al.picUrl },
                   publish_time: Number(d.publishTime) || null, duration_ms: Number(d.dt || d.duration) || null };
        });
        if (details.length) await rpc('upsert_song_details', { songs: details });
        await rpc('sync_playlist', { id: PSEUDO[pid].db, name: PSEUDO[pid].name, song_ids: ids });
        Filter._syncedP[pid] = key;
        return;
      }
      if (!/^\d+$/.test(String(pid))) return;
      const e = NCM.entity(pid);
      if (!e) return;
      const ids = (Filter.orig[pid] || e.trackIds).map((t) => String(t.id));
      const key = pid + ':' + ids.length + ':' + e.updateTime;
      if (Filter._synced === key) return;
      await rpc('sync_playlist', { id: pid, name: e.name, song_ids: ids, added_at: (Filter.orig[pid] || e.trackIds).map((t) => t.at || null),
                                   own: String(e.userId) === String(Sync.uid) ? 1 : null, update_time: e.updateTime,
                                   is_master: pid === String(Sync.masterId) ? 1 : null });
      Filter._synced = key;
    },

    async apply(pid) {
      if (pid === 'graph') { Graph.renderFilter(); await Graph.reloadKeepSel(true); return; }
      const e = NCM.entity(pid);
      if (!e) return;
      const st = Filter.get(pid);
      if (!Filter.active(pid)) { Filter.restore(pid); Bar.render(); return; }
      if (!Filter.orig[pid]) { Filter.orig[pid] = e.trackIds; if (PSEUDO[pid] && PSEUDO[pid].ver) (Filter._ver || (Filter._ver = {}))[pid] = PSEUDO[pid].ver(); }
      await Filter.ensureSynced(pid);
      const conds = st.conds.map(Filter.wire);
      const ids = await rpc('filter_ids', { playlist_id: pid, conditions: conds, sort: st.sort, match: st.match || 'all', search: Filter.q(pid) || undefined });
      const byId = new Map(Filter.orig[pid].map((t) => [String(t.id), t]));
      const next = ids.map((id) => byId.get(id)).filter(Boolean);
      Filter.applied[pid] = next;
      NCM.setTrackIds(pid, next);
      st.count = next.length;
      Bar.render();
      const sc = NCM.scrollContainer(document.querySelector('.ReactVirtualized__Grid'));
      if (sc) sc.scrollTop = Math.min(sc.scrollTop, 200);
    },

    restore(pid) {
      if (Filter.orig[pid]) {
        const o = Filter.orig[pid];
        delete Filter.applied[pid];
        NCM.setTrackIds(pid, o);   // (while Filter.orig still holds it: lists like 最近播放 recognise the restore)
        delete Filter.orig[pid];
      }
    },

    clear(pid) { const q = (Filter.state[pid] || {}).q; Filter.state[pid] = { conds: [], sort: null, q }; if (Filter.active(pid)) Filter.apply(pid); else { Filter.restore(pid); Bar.render(); } },

    addCond(pid, cond) {
      const st = Filter.get(pid);
      const same = st.conds.find((c) => c.field === cond.field && (c.op || 'in') === (cond.op || 'in') && F(c.field).kind === 'list');
      if (same && cond.values) {
        for (let i = 0; i < cond.values.length; i++) {
          if (!same.values.includes(cond.values[i])) { same.values.push(cond.values[i]); same.labels.push((cond.labels || cond.values)[i]); }
        }
      } else {
        st.conds.push(Object.assign({ op: 'in', values: [], labels: [] }, cond, { labels: cond.labels || (cond.values || []).slice() }));
      }
      return Filter.apply(pid);
    },

    // If the client reloads the playlist while filtered, take its new list as the original and filter again.
    onStore() {
      for (const pid of Object.keys(Filter.applied)) {
        const P = PSEUDO[pid];
        if (P && P.ver) {
          const v = P.ver(), was = (Filter._ver || (Filter._ver = {}))[pid];
          if (was == null) Filter._ver[pid] = v;
          else if (was !== v) {
            Filter._ver[pid] = v;
            const old = Filter.orig[pid];
            delete Filter.applied[pid]; delete Filter.orig[pid];
            if (old) P.set(old, true, was);
            if (P.resetOnVer) { const q = (Filter.state[pid] || {}).q; Filter.state[pid] = { conds: [], sort: null, q: q ? { mode: q.mode, text: '' } : undefined }; Bar.render(); continue; }
            if (Filter.active(pid)) {   // the new date's songs may still be loading
              let n = 0;
              const go = () => { if (P.get()) Filter.apply(pid); else if (n++ < 20) setTimeout(go, 300); };
              clearTimeout(Filter._re); Filter._re = setTimeout(go, 300);
            }
            continue;
          }
        }
        const e = NCM.entity(pid);
        if (e && e.trackIds !== Filter.applied[pid]) {
          if (PSEUDO[pid] && Filter.orig[pid]) {
            const was = new Set(Filter.applied[pid].map((t) => String(t.id))), had = new Set(Filter.orig[pid].map((t) => String(t.id)));
            const fresh = e.trackIds.filter((t) => !was.has(String(t.id)) && !had.has(String(t.id)));
            Filter.orig[pid] = fresh.length ? fresh.concat(Filter.orig[pid]) : Filter.orig[pid];
            if (!fresh.length && e.trackIds.length >= Filter.orig[pid].length) Filter.orig[pid] = e.trackIds;   // reloaded from scratch
          } else Filter.orig[pid] = e.trackIds;
          clearTimeout(Filter._re);
          Filter._re = setTimeout(() => Filter.apply(pid), 300);
        }
      }
    },
  };
  api.Filter = Filter;

  // ================================================================ native list columns
  const COLS = [
    { key: 'artist', label: '歌手', width: 140, min: 60, after: 'title' },
    { key: 'year', label: '发行日期', width: 96, min: 86 },
    { key: 'language', label: '语种', width: 72, min: 44 },
    { key: 'bpm', label: 'BPM', width: 54, min: 42 },
    { key: 'genre', label: '曲风', width: 120, min: 50 },
    { key: 'rectag', label: '推荐标签', width: 96, min: 50 },
    { key: 'rating', label: '评分', width: 82, min: 76 },
    { key: 'first_listen', label: '第一次听', width: 96, min: 76 },
    { key: 'fav', get label() { return favLabel(); }, width: 96, min: 76 },
    { key: 'play_count', label: '播放次数', width: 74, min: 52 },
    { key: 'comment_count', label: '评论数', width: 72, min: 52 },
  ];
  const IME = { on: false };   // an input method is composing a word in one of our boxes

  // ---------------------------------------------------------------- date picker
  // Our own small calendar for date boxes (data-dp), in the panel's style: the system one looks out of place.
  const DatePick = {
    el: null, inp: null, y: 0, m: 0, mode: 'days',
    parse(v) { const m = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(String(v || '').trim()); return m ? { y: +m[1], m: m[2] ? +m[2] - 1 : 0, d: m[3] ? +m[3] : 0 } : null; },
    fmt(y, m, d) { return `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`; },
    open(inp) {
      if (DatePick.inp === inp && DatePick.el && DatePick.el.isConnected) return;
      DatePick.close();
      const v = DatePick.parse(inp.value), t = new Date();
      DatePick.inp = inp; DatePick.y = v ? v.y : t.getFullYear(); DatePick.m = v ? v.m : t.getMonth(); DatePick.mode = 'days';
      const host = overlay().querySelector('.ui') || overlay();
      const el = document.createElement('div'); el.className = 'mn-dp';
      el.addEventListener('mousedown', (e) => e.preventDefault());   // keep the box focused
      el.addEventListener('click', DatePick.onClick);
      host.appendChild(el); DatePick.el = el; DatePick.render(); DatePick.place();
    },
    place() {
      const el = DatePick.el, inp = DatePick.inp; if (!el || !inp) return;
      const ir = inp.getBoundingClientRect();
      let left = Math.max(8, Math.min(ir.left, window.innerWidth - 252 - 8)), top = ir.bottom + 6;
      if (ir.bottom + 300 > window.innerHeight) top = ir.top - 300 - 6;   // no room below: open upwards
      el.style.left = left + 'px'; el.style.top = top + 'px';
    },
    close() { if (DatePick.el) DatePick.el.remove(); DatePick.el = null; DatePick.inp = null; },
    render() {
      const { y, m } = DatePick, el = DatePick.el; if (!el) return;
      const sel = DatePick.parse(DatePick.inp.value), t = new Date();
      if (DatePick.mode === 'years') {
        const y0 = y - (y % 12);
        el.innerHTML = `<div class="dph"><button data-dp="py">‹</button><b>${y0} – ${y0 + 11}</b><button data-dp="ny">›</button></div>
          <div class="dpy">${Array.from({ length: 12 }, (_, i) => y0 + i).map((yy) => `<span data-dp="y" data-v="${yy}" class="${sel && sel.y === yy ? 'on' : ''} ${yy === t.getFullYear() ? 'now' : ''}">${yy}</span>`).join('')}</div>`;
        return;
      }
      const first = new Date(y, m, 1), lead = (first.getDay() + 6) % 7, days = new Date(y, m + 1, 0).getDate();
      let cells = '';
      for (let i = 0; i < lead; i++) cells += '<span class="pad"></span>';
      for (let d = 1; d <= days; d++) {
        const on = sel && sel.y === y && sel.m === m && sel.d === d, now = t.getFullYear() === y && t.getMonth() === m && t.getDate() === d;
        cells += `<span data-dp="d" data-v="${d}" class="${on ? 'on' : ''} ${now ? 'now' : ''}">${d}</span>`;
      }
      el.innerHTML = `<div class="dph"><button data-dp="pm">‹</button><b data-dp="ym" title="选年份">${y}年${m + 1}月</b><button data-dp="nm">›</button></div>
        <div class="dpw">${['一', '二', '三', '四', '五', '六', '日'].map((x) => `<span>${x}</span>`).join('')}</div><div class="dpd">${cells}</div>
        <div class="dpf"><span data-dp="clear">清除</span><span data-dp="today">今天</span></div>`;
    },
    set(v) {
      const inp = DatePick.inp; if (!inp) return;
      inp.value = v;
      inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      DatePick.close();
      // finish the way each box finishes when typed into
      if (inp.dataset.in === 'lo' || inp.dataset.in === 'hi') Pop.rangeFromInputs();
      else if (inp.dataset.pin) inp.blur();
    },
    onClick(e) {
      const b = e.target.closest('[data-dp]'); if (!b) return;
      const a = b.dataset.dp;
      if (a === 'pm' || a === 'nm') { DatePick.m += a === 'pm' ? -1 : 1; if (DatePick.m < 0) { DatePick.m = 11; DatePick.y--; } if (DatePick.m > 11) { DatePick.m = 0; DatePick.y++; } }
      else if (a === 'py' || a === 'ny') DatePick.y += a === 'py' ? -12 : 12;
      else if (a === 'ym') DatePick.mode = 'years';
      else if (a === 'y') { DatePick.y = +b.dataset.v; DatePick.mode = 'days'; }
      else if (a === 'd') return DatePick.set(DatePick.fmt(DatePick.y, DatePick.m, +b.dataset.v));
      else if (a === 'today') { const t = new Date(); return DatePick.set(DatePick.fmt(t.getFullYear(), t.getMonth(), t.getDate())); }
      else if (a === 'clear') return DatePick.set('');
      DatePick.render();
    },
    bind(root) {
      root.addEventListener('click', (e) => { const i = e.target; if (i.dataset && i.dataset.dp !== undefined && i.tagName === 'INPUT') DatePick.open(i); });
      root.addEventListener('focusout', (e) => { if (e.target === DatePick.inp) setTimeout(() => { if (DatePick.inp && (ovRoot.activeElement !== DatePick.inp)) DatePick.close(); }, 150); });
      root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && DatePick.el) { DatePick.close(); e.stopPropagation(); } }, true);
    },
  };
  const NATIVE_MIN = { title: 160, album: 80 };
  const NAT_PIN = { num: 45, oper: 64, duration: 72 };   // NetEase's own fixed columns at their natural width
  const NAT_COLS = [['album', '专辑', '◉'], ['oper', '喜欢', '♥'], ['duration', '时长', '◔']];
  const natOn = (k) => colOn['nat_' + k] !== false;
  // all columns as they appear left to right: ours right after the title (歌手), 专辑, the rest of ours, 喜欢, 时长
  // every column after the title, ours and NetEase's own (专辑 / 喜欢 / 时长), in the user's order; the default puts
  // 歌手 first, then 专辑, our other columns, 喜欢, 时长. Rows are flex boxes, so CSS `order` lays them out this way.
  // 收藏时间: in one of your own lists, when the song went into it (我喜欢的音乐: 喜欢时间); anywhere else, the earliest time it
  // went into any of your lists (kept by the bridge even if it was removed and added again)
  function favLabel() { const pl = NCM.currentPlaylist(); const e = pl && !pl.pseudo ? NCM.entity(pl.id) : null; return e && Number(e.specialType) === 5 ? '喜欢时间' : '收藏时间'; }
  let _favCtx = null;
  function favCtx() {
    const pl = NCM.currentPlaylist();
    if (!pl || pl.pseudo || !pl.isOwn || String(pl.id) === String(Sync.masterId) || pl.name === MASTER_NAME) return null;
    const orig = Filter.original(pl.id) || (NCM.entity(pl.id) || {}).trackIds || [];
    const key = pl.id + ':' + orig.length + ':' + (pl.updateTime || '');
    if (!_favCtx || _favCtx.key !== key) _favCtx = { key, map: new Map(orig.map((t) => [String(t.id), t.at || null])) };
    return _favCtx.map;
  }
  function colSeq() {
    const cols = allCols().map((c) => Object.assign({ k: c.key }, c));
    const base = cols.filter((c) => c.after === 'title').concat([{ nat: 'album', k: 'nat:album' }], cols.filter((c) => c.after !== 'title'), [{ nat: 'oper', k: 'nat:oper' }, { nat: 'duration', k: 'nat:duration' }]);
    if (!colOrder.length) return base;
    const pos = new Map(colOrder.map((k, i) => [k, i]));
    const at = (c, i) => (pos.has(c.k) ? pos.get(c.k) : (pos.size + i));
    return base.map((c, i) => [c, at(c, i), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map((x) => x[0]);
  }
  const PROP_W = { tags: 140, number: 70, date: 96, year: 96, relation: 160 };
  const TYPE_LABEL = { tags: '标签', number: '数字', date: '日期', relation: '关联' };
  const Props = {
    list: [],
    async load() { try { Props.list = await rpc('list_props'); } catch (e) { Props.list = []; } },
    get(id) { return Props.list.find((p) => String(p.id) === String(id)); },
  };
  api.Props = Props;
  const cssKey = (k) => String(k).replace(/[^a-z0-9_-]/gi, '-');
  function allCols() {
    const base = COLS.concat(Props.list.map((p) => ({ key: 'prop:' + p.id, label: p.name, width: PROP_W[p.type] || 120, min: 50, prop: p })));
    if (!colOrder.length) return base;
    const pos = new Map(colOrder.map((k, i) => [k, i]));
    return base.slice().sort((a, b) => (pos.has(a.key) ? pos.get(a.key) : 900 + base.indexOf(a)) - (pos.has(b.key) ? pos.get(b.key) : 900 + base.indexOf(b)));
  }
  const meta = new Map(); // song id -> meta from DB
  const COL_DEFAULT = { artist: true, year: true, language: true, bpm: true, genre: false, rectag: false, rating: true, tags: true, first_listen: false, fav: false, play_count: false, comment_count: false };
  let colOn = Object.assign({}, COL_DEFAULT);
  let colW = {};   // user-set widths: our column keys plus native 'title' / 'album'
  api._colW = () => colW;
  let colOrder = [];   // user column order (keys)

  // ---------------------------------------------------------------- light / dark
  // Our colours follow NetEase's theme: its text colour (--colorBlack1) turns light in dark mode.
  const Theme = {
    dark: false,
    rgb(c) { const m = String(c || '').match(/rgba?\(([^)]+)\)/); return m ? m[1].split(',').map((x) => parseFloat(x)) : null; },
    lum(p) { return (0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2]) / 255; },
    check() {
      if (dead) return;
      const root = document.documentElement, cs = getComputedStyle(root);
      let ink = Theme.rgb(cs.getPropertyValue('--colorBlack1'));
      const body = Theme.rgb(getComputedStyle(document.body).color);
      if (!ink || (body && Theme.lum(body) > 0.55)) ink = body || ink;
      const dark = !!ink && Theme.lum(ink) > 0.55;
      let css = '';
      if (dark) {
        const sf = Theme.rgb(cs.getPropertyValue('--colorBackgroundWhite')), pg = Theme.rgb(cs.getPropertyValue('--colorBackground'));
        const surface = sf && Theme.lum(sf) < 0.35 ? `rgb(${sf.slice(0, 3)})` : '#2b2b32';
        const page = pg && Theme.lum(pg) < 0.35 ? `rgb(${pg.slice(0, 3)})` : '#1e1e24';
        // menus and the drawer sit one step lighter than the page, or their edges vanish into it
        const base = Theme.rgb(surface) || [43, 43, 50], pop = `rgb(${base.slice(0, 3).map((v) => Math.round(v + (255 - v) * 0.075)).join(',')})`;
        css = `html.mn-dark { --mn-surface: ${surface}; --mn-page: ${page}; --mn-pop: ${pop}; }`;
      }
      let st = document.getElementById('musicnotion-theme');
      if (!st) { st = document.createElement('style'); st.id = 'musicnotion-theme'; document.head.appendChild(st); }
      if (st.textContent !== css) st.textContent = css;
      if (dark === Theme.dark && Theme._init) return;
      Theme._init = true; Theme.dark = dark;
      root.classList.toggle('mn-dark', dark);
      const g = typeof Graph !== 'undefined' && Graph.el && Graph.el();
      try { if (Graph.el()) Graph.applySky(); } catch (e) { /* not built yet */ }   // 白天/夜晚 follows the mode unless picked
    },
    watch() {
      Theme.check();
      const mo = new MutationObserver(() => { clearTimeout(Theme._t); Theme._t = setTimeout(Theme.check, 150); });
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
      mo.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
      const mq = matchMedia('(prefers-color-scheme: dark)'), on = () => setTimeout(Theme.check, 300);
      mq.addEventListener('change', on);
      cleanups.push(() => { mo.disconnect(); mq.removeEventListener('change', on); });
    },
  };

  const ROW_CSS = `
    :root { --mn-ink: 40,50,72; --mn-surface: #fff; --mn-page: #f7f9fc; --mn-glass: rgba(255,255,255,.85);
      /* floating layers (menus, drawer, date picker), and coloured text that must stay readable on them */
      --mn-pop: var(--mn-surface); --mn-ring: rgba(15,15,15,.06); --mn-shade: rgba(15,15,15,.16); --mn-accent-ink: #e5323e; --mn-danger: #c43c3c; --mn-ok: #0f7b6c; }
    html.mn-dark { --mn-ink: 255,255,255; --mn-glass: rgba(44,44,52,.82);
      --mn-pop: #26262e; --mn-ring: rgba(255,255,255,.1); --mn-shade: rgba(0,0,0,.5); --mn-accent-ink: #ff6f79; --mn-danger: #ff7a7a; --mn-ok: #35b597; }
    footer.mn-above { z-index: 2147483060 !important; }
    html.mn-graph-open .cmd-portal { z-index: 2147483070 !important; }
    footer.mn-onart [class*=DefaultBarWrapper] { background: transparent !important; transition: background .4s; }
    footer.mn-onart, footer.mn-onart * { color: rgba(255,255,255,.9) !important; border-color: rgba(255,255,255,.12) !important; }
    footer.mn-onart svg [fill]:not([fill=none]):not([fill="#fff"]):not([fill="white"]) { fill: currentColor; }
    .mn-td { display: flex; align-items: center; align-self: stretch; flex: 0 0 auto; overflow: hidden; white-space: nowrap; padding: 0 8px;
      font-family: inherit; font-size: inherit; line-height: 1.3; color: inherit; box-sizing: border-box; font-variant-numeric: tabular-nums; }
    div.tr > .mn-td { font-size: 13px; color: var(--colorBlack55, rgba(var(--mn-ink),.55)); }
    .mn-th { cursor: pointer; user-select: none; }
    .mn-th:hover .mn-th-l { color: var(--colorBlack85, rgb(var(--mn-ink))); }
    .mn-th.mn-sorted { color: var(--colorBlack85, rgb(var(--mn-ink))); }
    .mn-th-s { font-size: 12px; margin-left: 2px; white-space: nowrap; }
    /* hover: the same rounded box and ↕ hint as NetEase's own sortable headers */
    .thead .mn-th { isolation: isolate; }
    .mn-bt { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; margin-left: 4px; border-radius: 4px;
      opacity: 0; color: inherit; cursor: pointer; transition: opacity .15s, background .15s; position: relative; z-index: 6; }
    .thead .mn-th:hover .mn-bt { opacity: .55; }
    .thead .mn-th .mn-bt:hover { opacity: 1; background: var(--colorBlack12, rgba(var(--mn-ink),.1)); }
    .thead .mn-th:hover::before { content: ''; position: absolute; left: 0; right: 0; top: 50%; height: 32px; transform: translateY(-50%);
      background: var(--colorBlack12, rgba(var(--mn-ink),.08)); border-radius: 8px; z-index: -1; }
    .thead .mn-th:not(.mn-sorted):hover .mn-th-s::after { content: '↕'; margin-left: 6px; opacity: .7; font-size: 13px; }
    .thead .th-title .sort-title[class*="artist"] { display: none !important; }
    .thead .sort-title { font-size: 0 !important; }
    .thead .sort-title .cmd-icon, .thead .sort-title svg { font-size: 14px !important; }
    .thead .th, .thead .mn-th { position: relative; }
    .mn-rs { position: absolute; top: 20%; bottom: 20%; right: -3px; width: 7px; cursor: col-resize; z-index: 7; }
    .mn-flow .thead .resizer { pointer-events: none !important; opacity: 0 !important; }   /* NetEase's own handle sat on ours and moved nothing */
    .mn-rs::after { content: ''; position: absolute; left: 3px; top: 0; bottom: 0; width: 1px; background: transparent; }
    .thead .tr:hover .mn-rs::after { background: rgba(var(--mn-ink),.15); }
    .mn-rs:hover::after, .mn-rs.on::after { background: #fc3d49 !important; width: 2px; left: 2px; }
    body.mn-resizing, body.mn-resizing * { cursor: col-resize !important; user-select: none !important; }
    .mn-td .mn-a { cursor: pointer; text-overflow: ellipsis; overflow: hidden; }
    .mn-go { display: none; flex: none; margin: 0 2px 0 1px; padding: 0 3px; border-radius: 4px; font-size: 11px; cursor: pointer; color: rgba(var(--mn-ink),.5); }
    .mn-go:hover { color: rgb(var(--mn-ink)); background: rgba(var(--mn-ink),.08); }
    .mn-ag { display: inline-flex; align-items: center; min-width: 0; overflow: hidden; }
    .mn-ag:hover .mn-go, .td-album:hover .mn-go { display: inline-block; }
    .td-album .album-more { display: flex; align-items: center; }
    .td-album .album-more > a { min-width: 0; overflow: hidden; text-overflow: ellipsis; }   /* long names end in … instead of being cut */
    /* clickable values (ours and NetEase's 专辑): one colour, darker on hover, never underlined */
    .mn-td .mn-a:hover { color: var(--colorBlack85, rgb(var(--mn-ink))); text-decoration: none; }
    .mn-flow .td-album, .mn-flow .td-album a { color: var(--colorBlack55, rgba(var(--mn-ink),.55)) !important; text-decoration: none !important; }
    .mn-flow .td-album a:hover { color: var(--colorBlack85, rgb(var(--mn-ink))) !important; text-decoration: none !important; }
    .mn-td.mn-c-artist { color: var(--colorBlack70, rgba(var(--mn-ink),.7)); }
    .mn-td.mn-c-artist .mn-sep { padding: 0 3px; opacity: .5; }
    .mn-stars { letter-spacing: 1px; font-size: 12px; cursor: pointer; }
    .mn-stars span { color: rgba(var(--mn-ink),.18); }
    .mn-stars span.on { color: #e5a50a; }
    div.tr:not(:hover) .mn-stars.mn-unrated { visibility: hidden; }
    .mn-stars span:hover, .mn-stars span:hover ~ span { }
    .mn-tags { display: flex; gap: 4px; align-items: center; min-width: 0; cursor: pointer; height: 100%; flex: 1; }
    .mn-pill { padding: 1px 7px; border-radius: 4px; background: rgba(252,61,73,.10); color: var(--mn-accent-ink); font-size: 12px; flex: none; max-width: 90px; overflow: hidden; text-overflow: ellipsis; }
    .mn-pill:hover { background: rgba(252,61,73,.2); }
    .mn-pill-g { background: rgba(var(--mn-ink),.07); color: rgba(var(--mn-ink),.8); }
    .mn-pill-g:hover { background: rgba(var(--mn-ink),.13); }
    .mn-rel { color: rgba(var(--mn-ink),.75); max-width: 120px; }
    .mn-more { font-size: 11px; opacity: .6; flex: none; }
    .mn-add { opacity: 0; font-size: 12px; color: rgba(var(--mn-ink),.45); flex: none; display: inline-flex; align-items: center; justify-content: center;
      width: 22px; height: 22px; border-radius: 6px; cursor: pointer; transition: background .12s, color .12s, transform .12s; }
    .mn-add:hover { background: rgba(var(--mn-ink),.08); color: rgb(var(--mn-ink)); transform: scale(1.15); }
    div.tr:hover .mn-add { opacity: 1; }
    .mn-icons { font-size: 11px; opacity: .55; flex: none; margin-left: 2px; }
    .mn-hide-artists .td-title h5.artists { display: none !important; }
    div.tr[data-index] .td-title .cmd-metacard-content, .tbody div.tr .td-title .cmd-metacard-content { cursor: pointer; }
    .mn-lyr { font-size: 12px; line-height: 18px; color: rgba(var(--mn-ink),.6); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; margin-top: 2px; }
    .mn-lyr .b { display: inline-block; font-size: 10px; line-height: 14px; padding: 0 3px; margin-right: 5px; border-radius: 3px; background: #5b6fd6; color: #fff; vertical-align: 1px; }
    .mn-lyr mark { background: none; color: #fc3d49; font-weight: 600; }
    .sub-title > .mn-lyr { flex: 1 1 auto; min-width: 0; margin: 0 0 0 6px; line-height: 15px; }
    .sub-title > .mn-lyr .b { line-height: 12px; }
    #musicnotion-bar { display: block; position: relative; z-index: 30; }
    .mn-native-search { display: none !important; }
    .mn-fakehead > .tr { display: flex; align-items: center; height: 40px; font-size: 13px; color: rgba(var(--mn-ink),.5); border-bottom: 1px solid rgba(var(--mn-ink),.06); }
    .mn-fakehead .mn-fth { box-sizing: border-box; padding: 0 10px; white-space: nowrap; overflow: hidden; }
    .mn-fakehead .mn-fth.th-num { text-align: center; padding: 0; }
    #musicnotion-search { display: inline-block; vertical-align: middle; }
    .mn-flash { position: absolute; inset: 0; pointer-events: none; border-radius: 8px; z-index: 4;
      box-shadow: inset 0 0 0 2px #fc3d49; background: rgba(252,61,73,.10); animation: mn-flash 2.4s ease-out forwards; }
    @keyframes mn-flash { 0%,60% { opacity: 1 } 100% { opacity: 0 } }
  `;

  const stop = (el) => { for (const ev of ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'pointerdown']) el.addEventListener(ev, (e) => e.stopPropagation()); };

  const Cols = {
    visible() { return allCols().filter((c) => colOn[c.key] !== false && (colOn[c.key] || c.prop)); },

    ensureCells(tr, header) {
      const sig = Cols.visible().map((c) => c.key + (c.prop ? c.prop.name : '') + c.label).join(',');
      if (tr.dataset.mnCols === sig) return;
      tr.querySelectorAll(':scope > .mn-td').forEach((n) => n.remove());
      const title = tr.querySelector(header ? ':scope > .th-title' : ':scope > .td-title');
      const oper = tr.querySelector(header ? ':scope > .th-oper' : ':scope > .td-oper') ||
                   tr.querySelector(header ? ':scope > .th-duration' : ':scope > .td-duration');
      if (!title) return;
      for (const c of Cols.visible()) {
        const cell = document.createElement('div');
        cell.className = `mn-td mn-c-${cssKey(c.key)}` + (header ? ' mn-th th' : '');
        cell.dataset.col = c.key;
        if (header) { cell.dataset.sort = c.key; cell.title = '点击排序'; cell.innerHTML = `<span class="mn-th-l">${esc(c.label)}</span>${c.prop && c.prop.type === 'tags' ? `<span class="mn-bt" data-batch="${c.prop.id}" title="批量添加或移除"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M2.5 8.6V3.2c0-.4.3-.7.7-.7h5.4l5 5-6.1 6.1z"/><circle cx="5.6" cy="5.6" r="1"/></svg></span>` : ''}<span class="mn-th-s"></span><span class="mn-rs" data-rs="${c.key}"></span>`; }
        else stop(cell);
        if (c.after === 'title') title.after(cell);
        else if (oper) tr.insertBefore(cell, oper);
        else tr.appendChild(cell);
      }
      if (header) {
        for (const nk of ['title', 'album']) {
          const th = tr.querySelector(`:scope > .th-${nk}`);
          if (th && !th.querySelector(':scope > .mn-rs')) {
            const h = document.createElement('span');
            h.className = 'mn-rs'; h.dataset.rs = nk;
            th.appendChild(h);
          }
        }
      }
      tr.dataset.mnCols = sig;
    },

    // 听歌排行 has no header row: build one that lines up with the rows, so our columns get titles too
    fakeHead() {
      const flow = NCM.flow();
      if (!flow || flow.querySelector('.thead:not(.mn-fakehead)')) return;
      const vw = flow.querySelector('[class*=StyledTableViewer]'), row = flow.querySelector('div.tr[data-index], .tbody div.tr');
      if (!vw || !row) return;
      let fh = vw.querySelector(':scope > .mn-fakehead');
      if (!fh) { fh = document.createElement('div'); fh.className = 'thead mn-fakehead'; fh.innerHTML = '<div class="tr"></div>'; vw.insertBefore(fh, vw.firstChild); }
      const tr = fh.firstChild;
      const nat = [...row.children].filter((c) => !c.classList.contains('mn-td'));
      const ws = nat.map((c) => Math.round(c.getBoundingClientRect().width));
      const sig = nat.map((c, i) => c.className + ws[i]).join('|');
      if (tr.dataset.nat === sig) return;
      const L = { num: '#', index: '#', title: '标题', album: '专辑', duration: '时长', playCount: '次数', like: '喜欢' };
      tr.dataset.nat = sig; tr.dataset.mnCols = '';
      tr.innerHTML = nat.map((c, i) => { const k = (String(c.className).match(/td-(\w+)/) || [])[1] || ''; return `<div class="th th-${k} mn-fth" style="width:${ws[i]}px;flex:0 0 ${ws[i]}px">${L[k] || ''}</div>`; }).join('');
    },
    header() {
      Cols.fakeHead();
      const fl = NCM.flow(), thead = fl && fl.querySelector('.thead .tr');
      // lists we don't manage (an artist's 热门歌曲, an album…): leave NetEase's own table alone
      for (const tr of document.querySelectorAll('.thead .tr')) {
        if (tr !== thead && tr.querySelector(':scope > .mn-td')) { tr.querySelectorAll(':scope > .mn-td').forEach((n) => n.remove()); delete tr.dataset.mnCols; }
      }
      if (thead) {
        Cols.ensureCells(thead, true);
        const pl = NCM.currentPlaylist();
        const st = pl ? Filter.get(pl.id).sort : null;
        for (const th of thead.querySelectorAll(':scope > .mn-th')) {
          const on = st && st.field === th.dataset.sort;
          const ind = th.querySelector('.mn-th-s');
          const txt = on ? ' ' + ARROW(st.dir) : '';
          if (ind && ind.textContent !== txt) ind.textContent = txt;
          th.classList.toggle('mn-sorted', !!on);
        }
      }
      const view = NCM.flow();
      if (view) view.classList.add('mn-hide-artists');   // the artist line under the title is never shown (歌手 has its own column)
    },

    renderRow(row, id) {
      Cols.ensureCells(row, false);
      // 专辑: clicking the name filters by it; the small ↗ after it opens NetEase's album page
      const al = row.querySelector(':scope > .td-album .album-more, :scope > .td-album');
      if (al && al.querySelector('a') && !al.querySelector('.mn-go')) al.insertAdjacentHTML('beforeend', '<span class="mn-go" data-go="album" title="打开专辑页">↗</span>');
      const m = meta.get(id) || {};
      const sig = id + '|' + JSON.stringify(m);
      if (row.dataset.mnSig === sig) return;
      row.dataset.mnSig = sig;
      row.dataset.mnSong = id;
      for (const cell of row.querySelectorAll(':scope > .mn-td')) {
        const k = cell.dataset.col;
        if (k === 'artist') {
          let names = m.artists && m.artists.length ? m.artists : null;
          if (!names) { const s = NCM.songOfRow(row); names = s && s.artists ? s.artists.split(' / ') : []; }
          cell.innerHTML = names.map((n) => `<span class="mn-ag"><span class="mn-a" data-f="artist" data-v="${esc(n)}" title="筛选「${esc(n)}」">${esc(n)}</span><span class="mn-go" data-go="artist" data-v="${esc(n)}" title="打开歌手页">↗</span></span>`).join('<span class="mn-sep">/</span>');
          cell.title = names.join(' / ');
        } else if (k === 'year') {
          cell.innerHTML = m.release ? `<span>${fmtDay(m.release)}</span>` : '';
        } else if (k === 'language' || k === 'genre' || k === 'rectag') {
          const vals = (k === 'language' ? m.languages : k === 'genre' ? m.genres : m.rectags) || [];
          cell.innerHTML = vals.map((v) => `<span class="mn-a" data-f="${k}" data-v="${esc(v)}">${esc(v)}</span>`).join('<span class="mn-sep">/</span>');
          cell.title = vals.join(' / ');
        } else if (k === 'first_listen') {
          if (m.first_listen) cell.innerHTML = `<span>${fmtDay(Number(m.first_listen))}</span>`;
          else cell.innerHTML = '';
        } else if (k === 'fav') {
          const ctx = favCtx(), t = ctx ? ctx.get(String(id)) : m.fav;
          cell.innerHTML = t ? `<span>${fmtDay(Number(t))}</span>` : '';
        } else if (k.startsWith('prop:')) {
          const pid = k.slice(5), p = Props.get(pid), v = (m.props || {})[pid];
          if (!p || v == null || (Array.isArray(v) && !v.length)) { cell.innerHTML = '<span class="mn-add" data-open="1">＋</span>'; cell.dataset.open = '1'; }
          else if (p.type === 'tags') { cell.innerHTML = v.map((x) => `<span class="mn-a" data-f="${k}" data-v="${esc(x)}">${esc(x)}</span>`).join('<span class="mn-sep">/</span>'); cell.title = v.join(' / '); }   // same look as 语种 / 曲风
          else if (p.type === 'relation') cell.innerHTML = `<span class="mn-tags">${v.slice(0, 2).map((x) => `<span class="mn-a mn-rel" data-jump="${x.id}" title="跳到这首歌">↗ ${esc(x.name)}</span>`).join('<span class="mn-sep">,</span>')}${v.length > 2 ? `<span class="mn-more">+${v.length - 2}</span>` : ''}</span>`;
          else cell.innerHTML = `<span>${esc(v)}</span>`;   // numbers and dates: no quick filter (a click edits)
          cell.title = Array.isArray(v) ? v.map((x) => x.name || x).join('、') : (v ?? '');
          if (v != null && !(Array.isArray(v) && !v.length)) delete cell.dataset.open;
        } else if (k === 'play_count') {
          cell.innerHTML = m.play_count != null ? `<span>${m.play_count}</span>` : '';
        } else if (k === 'comment_count') {
          cell.innerHTML = m.comment_count != null ? `<span title="${m.comment_count} 条评论">${fmtCount(m.comment_count)}</span>` : '';
        } else if (k === 'bpm') {
          cell.innerHTML = m.bpm ? `<span>${m.bpm}</span>` : '';
        } else if (k === 'rating') {
          const r = m.rating || 0;
          cell.innerHTML = `<span class="mn-stars ${r ? '' : 'mn-unrated'}">${[1, 2, 3, 4, 5].map((n) => `<span data-rate="${n}" class="${n <= r ? 'on' : ''}">★</span>`).join('')}</span>`;
        } else if (k === 'tags') {
          const tags = m.tags || [];
          const icons = (m.note ? '✎' : '') + (m.rel ? ` ⇄${m.rel}` : '');
          cell.innerHTML = `<span class="mn-tags" data-open="1">${tags.slice(0, 2).map((t) => `<span class="mn-pill" data-f="tag" data-v="${t.id}" data-l="${esc(t.name)}">${esc(t.name)}</span>`).join('')}` +
            (tags.length > 2 ? `<span class="mn-more">+${tags.length - 2}</span>` : '') +
            (icons ? `<span class="mn-icons">${icons}</span>` : '') + '<span class="mn-add">＋</span></span>';
          cell.title = tags.map((t) => t.name).join('、') || '添加标签、备注、关联';
        }
      }
    },

    onCellClick(e) {
      // ↗ next to an artist / album: NetEase's own page. A click on the album name itself filters instead.
      const go = e.target.closest && e.target.closest('.mn-go');
      if (go) {
        e.preventDefault(); e.stopPropagation();
        const row = go.closest('div.tr');
        if (go.dataset.go === 'album') { const a = go.parentElement.querySelector('a'); if (a) { Cols._passAlbum = true; a.click(); Cols._passAlbum = false; } return; }
        const raw = NCM.findProps(row, (p) => p.data && p.data.id != null && p.data.name != null, 6);
        const ars = raw ? (raw.data.ar || raw.data.artists || []) : [];
        const hit = ars.find((x) => x && x.name === go.dataset.v);
        if (hit && hit.id && String(hit.id) !== '0') { const h = NCM.history(); if (h) h.push('/userDetail/artist/' + hit.id); }
        else toast('未找到该歌手的主页');
        return;
      }
      const alA = !Cols._passAlbum && e.target.closest && e.target.closest('.mn-flow .td-album a');
      if (alA) {
        e.preventDefault(); e.stopPropagation();
        const pl = NCM.currentPlaylist(), name = (alA.getAttribute('title') || alA.textContent || '').trim();
        if (pl && name) Filter.addCond(pl.id, { field: 'album', values: [name], labels: [name] });
        return;
      }
      // native title column: skip its "sort by artist" modes (we have an artist column for that)
      if (e.target.closest && (e.target.closest('.mn-rs') || (Date.now() - Resize.endedAt < 300 && e.target.closest('.thead')))) {
        e.stopPropagation(); e.preventDefault(); return;
      }
      const titleTh = e.target.closest && e.target.closest('.thead .th-title');
      if (titleTh) { Cols.skipArtistSort(e.target, 0); return; }
      const tcell = e.target.closest && e.target.closest('div.tr[data-index] .td-title, .tbody div.tr .td-title');
      if (tcell && !e.target.closest('.cmd-metacard-resource, .cover, .tag, a, button')) {
        const row = tcell.closest('div.tr'), id = NCM.songIdOfRow(row);
        clearTimeout(Cols._tt);
        if (!id || e.detail > 1) return;            // second click of a double click: let it play
        Cols._tt = setTimeout(() => {
          const d = Drawer.el && Drawer.el();
          if (d && d.classList.contains('open') && Drawer.song && String(Drawer.song.id) === String(id)) { Drawer.close(); return; }
          Drawer.open(id, NCM.songOfRow(row));
        }, 300);
        return;
      }
      const cell = e.target.closest('.mn-td');
      if (!cell) return;
      if (cell.classList.contains('mn-th')) {
        e.stopPropagation();
        if (e.target.closest('.mn-rs') || Date.now() - Resize.endedAt < 300) return;
        const bt = e.target.closest('.mn-bt');
        if (bt) {   // 批量标签, tucked into the property's header
          if (Pop.cur && Pop.cur.kind === 'batch' && String(Pop.cur.field === 'artists' ? 'artists' : Pop.cur.pid) === bt.dataset.batch) Pop.close();
          else if (bt.dataset.batch === 'artists') Pop.open('batch', bt, { _from: 'batch', field: 'artists' });
          else Pop.open('batch', bt, { _from: 'batch', pid: bt.dataset.batch, onlyProp: true });
          return;
        }
        const pl = NCM.currentPlaylist();
        if (!pl) return;
        const st = Filter.get(pl.id), k = cell.dataset.sort;
        if (!st.sort || st.sort.field !== k) st.sort = { field: k, dir: 'asc' };
        else if (st.sort.dir === 'asc') st.sort = { field: k, dir: 'desc' };
        else st.sort = null;
        Filter.apply(pl.id).then(() => Cols.header());
        return;
      }
      const row = cell.closest('div.tr');
      const id = row && row.dataset.mnSong;
      if (!id) return;
      const pl = NCM.currentPlaylist();
      const rate = e.target.closest('[data-rate]');
      const f = e.target.closest('[data-f]');
      const jmp = e.target.closest('[data-jump]');
      if (jmp) { jump(jmp.dataset.jump); return; }
      if (rate) {
        const v = Number(rate.dataset.rate);
        const cur = (meta.get(id) || {}).rating || 0;
        rpc('set_rating', { song: NCM.songOfRow(row) || { id }, rating: cur === v ? 0 : v }).then(() => Cols.refresh([id]), (er) => toast(er.message));
      } else if (f && pl) {
        const field = f.dataset.f, v = f.dataset.v;
        const pp = field.startsWith('prop:') ? Props.get(field.slice(5)) : null;
        if (pp && ['date', 'year'].includes(pp.type)) Filter.addCond(pl.id, { field, op: 'between', values: [v, v], labels: [v] });
        else if (pp && pp.type !== 'tags') Filter.addCond(pl.id, { field, op: 'between', values: [Number(v), Number(v)], labels: [String(v)] });
        else if (field === 'bpm') Filter.addCond(pl.id, { field: 'bpm', op: 'between', values: [Number(v) - 5, Number(v) + 5], labels: [`${Number(v) - 5}–${Number(v) + 5}`] });
        else if (field === 'play_count' || field === 'comment_count') Filter.addCond(pl.id, { field, op: 'between', values: [Number(v), null], labels: [`≥ ${field === 'comment_count' ? fmtCount(Number(v)) : v}`] });
        else if (field === 'year' || field === 'first_listen') Filter.addCond(pl.id, { field, op: 'between', values: [`${v}-01-01`, `${v}-12-31`], labels: [String(v)] });
        else Filter.addCond(pl.id, { field, values: [v], labels: [f.dataset.l || v] });
      } else if ((cell.dataset.col || '').startsWith('prop:') && Props.get(cell.dataset.col.slice(5)) && Props.get(cell.dataset.col.slice(5)).type !== 'relation') {
        e.stopPropagation();
        if (Pop.cur && Pop.cur.kind === 'propval' && Pop.cur.sid === id && Pop.cur.pid === cell.dataset.col.slice(5)) { Pop.close(); return; }
        Pop.open('propval', cell, { pid: cell.dataset.col.slice(5), sid: id, song: NCM.songOfRow(row) });
      } else if (e.target.closest('[data-open]') || cell.dataset.open) {
        Drawer.open(id, NCM.songOfRow(row));
      }
    },

    skipArtistSort(target, n) {
      setTimeout(() => {
        const s = document.querySelector('.thead .th-title .sort-title');
        if (s && /artist/i.test(s.className) && n < 3) {
          target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          Cols.skipArtistSort(target, n + 1);
        }
      }, 60);
    },

    _fetching: false,
    async decorateOnly() { Cols._noFill = true; try { await Cols.decorate(); } finally { Cols._noFill = false; } },
    async decorate() {
      if (dead) return;
      Cols.header();
      const fl = NCM.flow();
      const rows = NCM.rows().filter((r) => {
        if (fl && fl.contains(r)) return true;
        if (r.querySelector(':scope > .mn-td')) { r.querySelectorAll(':scope > .mn-td').forEach((n) => n.remove()); delete r.dataset.mnCols; delete r.dataset.mnSig; }
        return false;
      });
      const pairs = [], missing = [];
      for (const row of rows) {
        const id = NCM.songIdOfRow(row);
        if (!id) continue;
        pairs.push([row, id]);
        if (!meta.has(id)) missing.push(id);
      }
      if (missing.length && !Cols._fetching) {
        Cols._fetching = true;
        try {
          const res = await rpc('song_meta', { ids: [...new Set(missing)] });
          for (const [k, v] of Object.entries(res)) meta.set(k, v);
        } catch (e) { /* bridge offline */ } finally { Cols._fetching = false; }
      }
      for (const [row, id] of pairs) if (row.isConnected) Cols.renderRow(row, id);
      Layout.update();
      Cols.lyrics(pairs);
      if (!Cols._noFill) { clearTimeout(Cols._fillT); Cols._fillT = setTimeout(() => Sync.fillVisible(pairs), 1200); }
    },

    // with a 歌词 filter: show the line that matched under each title, the keyword highlighted
    _lyr: { q: null, map: new Map(), busy: false },
    async lyrics(pairs) {
      const pl = NCM.currentPlaylist();
      const q = pl ? Filter.lyricQ(pl.id) : '';
      const L = Cols._lyr;
      if (!q) { if (L.q) { L.q = null; document.querySelectorAll('.mn-lyr').forEach((n) => n.remove()); } return; }
      if (L.q !== q) { L.q = q; L.map = new Map(); document.querySelectorAll('.mn-lyr').forEach((n) => n.remove()); }
      const need = pairs.map(([, id]) => id).filter((id) => !L.map.has(id));
      if (need.length && !L.busy) {
        L.busy = true;
        try { const res = await rpc('lyric_lines_many', { ids: [...new Set(need)], q }); for (const id of need) L.map.set(id, res[id] || ''); }
        catch (e) { /* offline */ } finally { L.busy = false; }
      }
      if (L.q !== q) return;
      const terms = q.split(/\s+/).filter(Boolean);
      const mark = (line) => {
        // keep the part around the first match if the line is long
        let start = 0;
        const low = line.toLowerCase(), at = low.indexOf(terms[0].toLowerCase());
        if (line.length > 40 && at > 14) start = at - 12;
        let txt = (start ? '…' : '') + line.slice(start);
        let out = esc(txt);
        for (const t of terms) out = out.replace(new RegExp(esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => `<mark>${m}</mark>`);
        return out;
      };
      for (const [row, id] of pairs) {
        if (!row.isConnected) continue;
        const line = L.map.get(id);
        const host = row.querySelector('.td-title h5.artists') ? row.querySelector('.td-title h5.artists').parentElement : row.querySelector('.td-title');
        if (!host) continue;
        let el = host.querySelector(':scope > .mn-lyr');
        if (!line) { if (el) el.remove(); continue; }
        if (!el) { el = document.createElement('div'); el.className = 'mn-lyr'; host.appendChild(el); }
        const html = `<span class="b">词</span>${mark(line)}`;
        if (el.innerHTML !== html) { el.innerHTML = html; el.title = line; }
      }
    },

    async refresh(ids) {
      try {
        const res = await rpc('song_meta', { ids });
        for (const [k, v] of Object.entries(res)) meta.set(k, v);
      } catch (e) { /* ignore */ }
      Cols.decorate();
    },

    reset() {
      document.querySelectorAll('.mn-td').forEach((n) => n.remove());
      document.querySelectorAll('[data-mn-cols]').forEach((n) => { delete n.dataset.mnCols; delete n.dataset.mnSig; });
      Cols.decorate();
    },
  };
  api.Cols = Cols;


  // ================================================================ column widths, resizing, horizontal scrolling
  const Layout = {
    style: null, x: 0, need: 0, avail: 0, on: false,
    width(key) { const c = allCols().find((x) => x.key === key); return colW[key] || (c ? c.width : 0); },
    flow() { const f = NCM.flow(); if (f) f.classList.add('mn-flow'); return f; },
    viewer() { const f = NCM.flow(), th = f && f.querySelector('.thead'); return th ? th.parentElement : null; },

    update() {
      if (dead) return;
      if (!Layout.style || !Layout.style.isConnected) {
        Layout.style = document.createElement('style');
        Layout.style.id = 'musicnotion-layout';
        document.head.appendChild(Layout.style);
      }
      const flow = Layout.flow(), viewer = Layout.viewer();
      if (viewer !== Layout._v) { Layout._v = viewer; Layout.x = 0; }   // a new page starts at the left edge
      let css = '';
      for (const c of allCols()) { const w = Layout.width(c.key); css += `.mn-c-${cssKey(c.key)}{width:${w}px!important;flex:0 0 ${w}px!important;}`; }
      for (const nk of ['title', 'album']) if (colW[nk]) css += `.mn-flow .td-${nk},.mn-flow .th-${nk},.mn-fakehead .th-${nk}{width:${colW[nk]}px!important;flex:0 0 ${colW[nk]}px!important;max-width:none!important;}`;
      css += '#page_pc_personalhomepage .list.mn-flow{border-top:none!important;}';   // 听歌排行: no rule above our bar
      for (const [nk] of NAT_COLS) if (!natOn(nk)) css += `.mn-flow .td-${nk},.mn-flow .th-${nk},.mn-fakehead .th-${nk}{display:none!important;}`;
      // column order: # and 标题 first, then every column in the chosen order (anything else NetEase adds goes last)
      css += '.mn-flow .tr>*{order:900}.mn-flow .tr>.td-num,.mn-flow .tr>.th-num{order:0}.mn-flow .tr>.td-title,.mn-flow .tr>.th-title{order:1}';
      colSeq().forEach((c, i) => {
        css += c.nat ? `.mn-flow .tr>.td-${c.nat},.mn-flow .tr>.th-${c.nat}{order:${i + 2}}` : `.mn-flow .tr>.mn-c-${cssKey(c.key)}{order:${i + 2}}`;
      });
      // how wide the table wants to be: the fixed-width cells as they really are, plus 标题 / 专辑 at their minimum
      // (those two stretch to fill whatever room there is, so their current width says nothing)
      let fixed = 45 + (natOn('oper') ? 60 : 0) + (natOn('duration') ? 72 : 0) + 16 + (colW.title || NATIVE_MIN.title + 60) + (natOn('album') ? (colW.album || NATIVE_MIN.album + 40) : 0) +
                    Cols.visible().reduce((a, c) => a + Layout.width(c.key), 0);
      const hr = flow && flow.querySelector('.thead .tr');
      const pin = {};   // native cells shrink to different widths in the header and in rows; pinned when scrolling
      if (hr) {
        const cs = getComputedStyle(hr);
        let w = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        for (const k of hr.children) {
          if (getComputedStyle(k).display === 'none') continue;
          if (k.classList.contains('mn-td')) { w += Layout.width(k.dataset.col) || k.offsetWidth; continue; }
          const m = /\bth-([a-z]+)/.exec(k.className); if (!m) { w += k.offsetWidth; continue; }
          const nk = m[1], td = flow.querySelector(`div.tr[data-index] .td-${nk}`);
          const pw = nk === 'title' ? (colW.title || NATIVE_MIN.title) : nk === 'album' ? (colW.album || NATIVE_MIN.album)
                   : NAT_PIN[nk] || Math.ceil(Math.max(48, k.scrollWidth, td ? td.scrollWidth : 0));
          pin[nk] = pw; w += pw;
        }
        if (w > 100) fixed = Math.ceil(w);
      }
      Layout.avail = flow ? flow.clientWidth : 0;
      Layout.need = fixed;
      Layout.on = !!(flow && viewer && fixed > Layout.avail + 4);
      if (Layout.on) {
        Layout.x = Math.max(0, Math.min(Layout.x, fixed - Layout.avail));
        css += `.mn-flow{overflow-x:clip!important;}
          .mn-hs{min-width:${fixed}px!important;}
          .mn-hs .ReactVirtualized__Grid,.mn-hs .ReactVirtualized__Grid__innerScrollContainer{width:${fixed}px!important;min-width:${fixed}px!important;max-width:none!important;}`;
        for (const nk in pin) css += `.mn-hs .td-${nk},.mn-hs .th-${nk}{width:${pin[nk]}px!important;flex:0 0 ${pin[nk]}px!important;min-width:0!important;max-width:none!important;}.mn-hs .td-${nk}{overflow:hidden;}`;
        css += `.mn-hs .tr{width:${fixed}px!important;min-width:${fixed}px!important;}`;
        viewer.classList.add('mn-hs');
        viewer.style.marginLeft = `${-Layout.x}px`;   // not a transform: that would capture NetEase's fixed 定位 button
      } else if (viewer) {
        Layout.x = 0;
        viewer.classList.remove('mn-hs');
        viewer.style.marginLeft = '';
        // no scrolling and 标题 / 专辑 set to fixed widths: nothing stretches, so the spare room is shared out
        // among the columns in proportion to their widths (序号 / 操作 / 时长 keep their size)
        if (hr) {
          const vis = [...hr.children].filter((k) => getComputedStyle(k).display !== 'none');
          const has = (nk) => vis.some((k) => k.classList.contains('th-' + nk));
          if ((!has('title') || colW.title) && (!has('album') || colW.album) && vis.length) {
            for (const k of vis) {
              let sel = '', w = 0;
              if (k.classList.contains('mn-td')) { sel = `.mn-c-${cssKey(k.dataset.col)}`; w = Layout.width(k.dataset.col); }
              else {
                const m = /\bth-([a-z]+)/.exec(k.className);
                if (m && (m[1] === 'title' || m[1] === 'album')) { sel = `.td-${m[1]},.mn-flow .tr>.th-${m[1]}`; w = colW[m[1]]; }
              }
              if (sel && w > 0) css += `.mn-flow .tr>${sel}{flex-grow:${w}!important;max-width:none!important;}`;
            }
          }
        }
      }
      if (Layout.style.textContent !== css) Layout.style.textContent = css;
      Layout.bindFlow(flow);
    },

    bindFlow(flow) {
      if (!flow || flow.__mnWheel === api) return;   // bound by this copy of the panel (a reloaded one binds afresh)
      flow.__mnWheel = api;
      // a horizontal swipe, once started, keeps the horizontal axis for a moment, so small vertical wobbles don't break it
      let lockT = 0;
      flow.addEventListener('wheel', (e) => {
        if (dead || flow.__mnWheel !== api || !Layout.on) return;
        const now = performance.now(), ax = Math.abs(e.deltaX), ay = Math.abs(e.deltaY);
        let dx = 0;
        if (e.shiftKey && !ax) dx = e.deltaY;
        else if (ax > ay || (now - lockT < 160 && ax > 0)) dx = e.deltaX;
        if (!dx) return;
        lockT = now;
        e.preventDefault();
        Layout.scrollBy(dx);
      }, { passive: false });
    },

    max() { return Math.max(0, Layout.need - Layout.avail); },
    // wheel steps are gathered and applied once per frame: one layout per frame, not one per event
    scrollBy(dx) {
      Layout._tx = Math.max(0, Math.min((Layout._tx != null && Layout._raf ? Layout._tx : Layout.x) + dx, Layout.max()));
      if (Layout._raf) return;
      Layout._raf = requestAnimationFrame(() => { Layout._raf = 0; Layout.scrollTo(Layout._tx); });
    },
    scrollTo(x) {
      const viewer = Layout.viewer();
      Layout.x = Math.round(Math.max(0, Math.min(x, Layout.max())));
      if (viewer) viewer.style.marginLeft = `${-Layout.x}px`;
    },

    drawBar() {},
  };
  api.Layout = Layout;

  const Resize = {
    endedAt: 0,
    onDown(e) {
      const h = e.target.closest && e.target.closest('.mn-rs');
      if (!h) return;
      e.preventDefault(); e.stopPropagation();
      const key = h.dataset.rs;
      const cell = h.parentElement;
      const start = cell.getBoundingClientRect().width, x0 = e.clientX;
      const min = NATIVE_MIN[key] || (allCols().find((c) => c.key === key) || {}).min || 40;
      h.classList.add('on');
      document.body.classList.add('mn-resizing');
      const mv = (ev) => { colW[key] = Math.round(Math.max(min, start + ev.clientX - x0)); Layout.update(); };
      const up = () => {
        window.removeEventListener('mousemove', mv, true); window.removeEventListener('mouseup', up, true);
        h.classList.remove('on'); document.body.classList.remove('mn-resizing');
        Resize.endedAt = Date.now();
        rpc('set_meta', { key: 'col_widths', value: colW }).catch(() => {});
      };
      window.addEventListener('mousemove', mv, true); window.addEventListener('mouseup', up, true);
    },
    onDbl(e) {   // double-click a handle: back to the default width
      const h = e.target.closest && e.target.closest('.mn-rs');
      if (!h) return;
      e.preventDefault(); e.stopPropagation();
      delete colW[h.dataset.rs];
      Layout.update();
      rpc('set_meta', { key: 'col_widths', value: colW }).catch(() => {});
    },
  };

  // ================================================================ jump to a song's position
  async function waitFor(fn, timeout = 8000, step = 120) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(step); }
    return null;
  }

  async function jump(songId, playlistId) {
    songId = String(songId);
    let cur = NCM.currentPlaylist();
    if (!playlistId) {
      if (cur && cur.trackIds.includes(songId)) playlistId = cur.id;
      else {
        const pls = await rpc('playlists_for_song', { id: songId });
        if (!pls.length) { toast('这首歌不在你的歌单中'); return; }
        const m = pls.find((p) => p.is_master) || pls[0];
        playlistId = m.playlist_id;
      }
    }
    playlistId = String(playlistId);
    if (!cur || cur.id !== playlistId) {
      const h = NCM.history();
      if (!h) { toast('无法跳转页面'); return; }
      h.push('/playlist/' + playlistId);
      cur = await waitFor(() => { const c = NCM.currentPlaylist(); return c && c.id === playlistId && document.querySelector('div.tr[data-index]') ? c : null; }, 10000);
      if (!cur) { toast('打开歌单超时'); return; }
    }
    if (Filter.active(playlistId) && !cur.visibleIds.includes(songId)) {
      Filter.clear(playlistId);
      await sleep(400);
      cur = NCM.currentPlaylist();
    }
    const index = cur.visibleIds.indexOf(songId);
    if (index < 0) { toast('歌单中未找到这首歌'); return; }
    const row = await scrollToIndex(index, songId);
    if (!row) { toast(`已滚动到第 ${index + 1} 首附近`); return null; }
    const fl = document.createElement('div');
    fl.className = 'mn-flash';
    row.appendChild(fl);
    setTimeout(() => fl.remove(), 2600);
    return row;
  }
  api.jump = jump;

  async function play(songId, playlistId) {
    const row = await jump(songId, playlistId);
    if (!row) return;
    const r = row.getBoundingClientRect();
    const opt = { bubbles: true, cancelable: true, view: window, clientX: r.left + 80, clientY: r.top + r.height / 2, detail: 2 };
    const target = row.querySelector('.td-num') || row;
    target.dispatchEvent(new MouseEvent('dblclick', opt));
  }
  api.play = play;

  async function songDetails(order) {
    const songs = [];
    for (let i = 0; i < order.length; i += 400) {
      const d = await post('/api/v3/song/detail', { c: JSON.stringify(order.slice(i, i + 400).map((id) => ({ id }))) });
      const byId = new Map((d.songs || []).map((x) => [String(x.id), x]));
      for (const id of order.slice(i, i + 400)) if (byId.has(id)) songs.push(byId.get(id));
    }
    // in the shape NetEase's play list expects: string ids (the list marks the playing row by comparing them)
    // and artists / album beside ar / al (without them the player shows 未知歌手)
    return songs.map((x) => Object.assign({}, x, { id: String(x.id), artists: x.ar || x.artists || [], album: x.al || x.album || {}, duration: x.dt || x.duration }));
  }

  // where the songs came from, so the player names the list and the page marks the playing row
  function listSource(pl) {
    return pl && !pl.pseudo ? { resource: { id: String(pl.id), name: pl.name }, from: { scene: 'playlist', text: pl.name, href: '/playlist/' + pl.id } }
      : { resource: {}, from: { scene: 'artist', text: (pl && pl.name) || '', href: NCM.path() } };
  }
  function listAction(actionId, songs, pl) {
    const src = listSource(pl);
    return NCM.store().dispatch({ type: 'async:action/doAction', payload: { actionId, data: { resource: src.resource, resourceType: 'track', from: Object.assign({ listData: songs }, src.from) } } });
  }

  // 播放这 N 首: NetEase's own "play all" with exactly these songs, which replaces the play list
  async function playShown(ids, pid) {
    const pl = NCM.currentPlaylist();
    try {
      const songs = await songDetails(ids);
      if (!songs.length) { toast('未能获取歌曲信息，请稍后再试'); return; }
      // when the queue already comes from this same list, NetEase only jumps to the song instead of replacing:
      // go through a neutral source first
      const cur = ((NCM.store().getState().playing || {}).curPlaying || {}).href;
      if (cur && cur === listSource(pl).from.href) { await listAction('playAll', songs, null); await sleep(400); }
      await listAction('playAll', songs, pl);
      await sleep(900);
      const n = Graph.queueLen();
      toast(n === songs.length || n == null ? `正在播放筛选出的 ${songs.length} 首` : `已开始播放（播放列表现在有 ${n} 首）`);
    } catch (e) { toast('播放失败：' + e.message); void pid; }
  }

  // 加入播放列表: hand the songs to NetEase's own "add to play list" action
  async function queueSongs(order, label) {
    try {
      const songs = await songDetails(order);
      if (!songs.length) { toast('未能获取歌曲信息，请稍后再试'); return; }
      const before = Graph.queueLen();
      await listAction('addToPlayList', songs, NCM.currentPlaylist());
      await sleep(700);
      const after = Graph.queueLen();
      const added = after != null && before != null ? after - before : null, dup = added != null && added >= 0 ? songs.length - added : 0;
      toast(`已把${label}加入播放列表` + (dup > 0 && added > 0 ? `（其中 ${dup} 首已在列表中）` : added === 0 ? '（均已在列表中）' : ''));
    } catch (e) { toast('添加失败：' + e.message); }
  }

  async function scrollToIndex(index, songId) {
    for (let attempt = 0; attempt < 25; attempt++) {
      const any = document.querySelector('div.tr[data-index]');
      const grid = any && any.closest('.ReactVirtualized__Grid');
      const sc = grid && NCM.scrollContainer(grid);
      if (!sc) { await sleep(150); continue; }
      const rowH = any.offsetHeight || 56;
      const gridTop = grid.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
      sc.scrollTop = Math.max(0, gridTop + index * rowH - sc.clientHeight / 2 + rowH / 2);
      await sleep(attempt < 3 ? 80 : 200);
      const row = document.querySelector(`div.tr[data-index="${index}"]`);
      if (row && (!songId || NCM.songIdOfRow(row) === songId)) return row;
    }
    return null;
  }

  const fmtDay = (ms) => { if (!ms) return ''; const d = new Date(Number(ms)); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const isDateField = (k) => k === 'year' || k === 'first_listen' || k === 'fav' || (String(k).startsWith('prop:') && ['date', 'year'].includes((Props.get(k.slice(5)) || {}).type));
  const rangeLabel = (lo, hi, isDate) => {
    if (isDate) {
      const y = (v) => (v ? String(v).slice(0, 4) : '');
      const yl = lo && /-01-01$/.test(lo), yh = hi && /-12-31$/.test(hi);
      if (lo && hi) return yl && yh ? (y(lo) === y(hi) ? y(lo) : `${y(lo)}–${y(hi)}`) : `${lo} – ${hi}`;
      if (lo) return yl ? `${y(lo)} 年起` : `${lo} 起`;
      if (hi) return yh ? `${y(hi)} 年及以前` : `至 ${hi}`;
    }
    if (lo != null && lo !== '' && (hi == null || hi === '')) return `≥ ${lo}`;
    if (hi != null && hi !== '' && (lo == null || lo === '')) return `≤ ${hi}`;
    return lo != null && lo !== '' && hi != null && hi !== '' ? (String(lo) === String(hi) ? String(lo) : `${lo} – ${hi}`) : lo != null && lo !== '' ? `${lo} 起` : hi != null && hi !== '' ? `至 ${hi}` : '';
  };
  // 123456 → 12.3万, like NetEase writes big numbers
  const fmtDur = (sec) => (sec == null || sec === '' ? '' : `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`);
  const fmtCount = (n) => (n == null ? '' : n >= 100000000 ? (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿' : n >= 10000 ? (n / 10000).toFixed(1).replace(/\.0$/, '') + '万' : String(n));

  // Every cover we show goes through here. What is being looked at comes first (2: panels and details, 1: the songs
  // lit in the graph, 0: the rest of the graph). NetEase's client fetches only about three pictures at a time however
  // many are asked for, so we never hand it more than that: whatever matters next goes next, instead of waiting
  // behind hundreds of dots. The 72 px webp is what its own song lists use, and comes twice as fast as other sizes.
  // Now and then a picture gets stuck: if others keep arriving meanwhile, another server is asked as well (they all hold
  // the same pictures) and the first answer wins. If nothing arrives at all the servers are out of reach: asking more
  // would only lengthen the queue, so we wait for the error (about 5 s) and try again shortly after. Only https: plain http can hang for seconds and hold up the rest.
  const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const Covers = {
    all: new Map(), wait: [[], [], []], active: 0, slow: {}, okAt: 0, RETRY: 3000, ROOM: 3, S: 72, L: 140,
    parts(u) { const m = /^https?:\/\/(p\d+)\.music\.126\.net(\/[^?]+)/.exec(u || ''); return m && { host: m[1], path: m[2] }; },
    entry(u, px) {
      const w = Covers.parts(u), key = (w ? w.path : u) + '@' + px;
      let e = Covers.all.get(key);
      if (!e) Covers.all.set(key, e = { u, px, state: '', img: null, src: '', at: 0, subs: [] });   // state: '' | wait | load | ok | fail
      return e;
    },
    // ask for a cover; `then(e)` runs once it is there or given up on (e.state 'ok' / 'fail')
    want(u, px, pr, then) {
      const e = Covers.entry(u, px);
      if (e.state === 'ok') { if (then) then(e); return e; }
      if (e.state === 'fail' && Date.now() - e.at < Covers.RETRY) { if (then) then(e); return e; }
      if (then) e.subs.push(then);
      if (e.state === 'load' || (e.state === 'wait' && e.pr >= pr)) return e;
      if (e.state === 'wait') { const q = Covers.wait[e.pr], i = q.indexOf(e); if (i >= 0) q.splice(i, 1); }
      e.state = 'wait'; e.pr = pr; Covers.wait[pr].push(e);
      Covers.next();
      return e;
    },
    // the graph asks again on every frame for what is on screen now: forget what it asked for before
    dropGraph() { for (const pr of [0, 1]) { for (const e of Covers.wait[pr]) e.state = ''; Covers.wait[pr] = []; } },
    next() {
      for (const pr of [2, 1, 0]) while (Covers.wait[pr].length && Covers.active < Covers.ROOM) Covers.load(Covers.wait[pr].shift());
      // nothing to do while the graph is open: fetch the covers it hasn't shown yet, so moving around finds them ready
      while (Covers.active < 2 && Date.now() > (Covers.rest || 0) && Graph.el() && Graph.el().classList.contains('open')) {
        const nodes = Graph.nodes || [];
        if (Covers.of !== nodes) { Covers.of = nodes; Covers.i = 0; }
        while (Covers.i < nodes.length && !(nodes[Covers.i].cover && Covers.entry(nodes[Covers.i].cover, Covers.S).state === '')) Covers.i++;
        if (Covers.i >= nodes.length) break;
        Covers.load(Covers.entry(nodes[Covers.i++].cover, Covers.S));
      }
    },
    urls(e) {
      const w = Covers.parts(e.u);
      if (!w) return [e.u];
      const bad = (h) => (Covers.slow[h] || 0) > Date.now() ? 1 : 0;
      return [...new Set([w.host, 'p1', 'p2'])].sort((a, b) => bad(a) - bad(b))
        .map((h) => `https://${h}.music.126.net${w.path}?imageView=&thumbnail=${e.px}y${e.px}&type=webp&rotate=0&tostatic=0`);
    },
    load(e) {
      e.state = 'load'; Covers.active++;
      const urls = Covers.urls(e), tries = [];
      let i = 0, failed = 0, over = false, timer = 0;
      const end = (img) => {
        if (over) return;
        over = true; clearTimeout(timer); Covers.active--;
        for (const t of tries) if (t !== img) { t.onload = t.onerror = null; t.src = BLANK; }
        e.state = img ? 'ok' : 'fail'; e.img = img || null; e.src = img ? img.src : ''; e.at = Date.now();
        if (img) Covers.okAt = e.at;
        else {
          Covers.rest = e.at + 60000;
          clearTimeout(Covers.again);   // the graph asks for what it still misses when it is drawn again
          Covers.again = setTimeout(() => { if (!dead && Graph.el() && Graph.el().classList.contains('open')) Graph.redraw(); }, Covers.RETRY + 500);
        }
        for (const f of e.subs.splice(0)) { try { f(e); } catch (x) { /* its element is gone */ } }
        if (!dead) Covers.next();
      };
      const go = () => {
        clearTimeout(timer);
        if (over) return;
        if (i >= urls.length) { timer = setTimeout(() => end(null), 6000); return; }
        const img = new Image(), url = urls[i++], host = url.slice(8, 10);
        tries.push(img);
        img.onload = () => end(img);
        img.onerror = () => { Covers.slow[host] = Date.now() + 60000; if (++failed >= urls.length) end(null); else if (img === tries[tries.length - 1]) go(); };
        img.src = url;
        const began = Date.now();
        const check = () => {
          if (Covers.okAt > began) { Covers.slow[host] = Date.now() + 60000; go(); }   // only this one is stuck
          else if (Date.now() - began > 12000) go();
          else timer = setTimeout(check, 500);
        };
        timer = setTimeout(check, 2500);
      };
      go();
    },
    // <img> for a cover; the watcher below fills it in as soon as it is on the page. A bigger one starts with the small one.
    html(u, px, cls = '') {
      const e = Covers.entry(u, px), small = Covers.entry(u, Covers.S), now = e.src || small.src;
      return `<img class="${cls}${now ? '' : ' nocover'}" src="${esc(now || BLANK)}"${e.src ? '' : ` data-cover="${esc(u)}" data-px="${px}"`}>`;
    },
    fill(el, n = 0) {
      const u = el.dataset.cover, px = Number(el.dataset.px);
      let full = false;
      const show = (e, last) => {
        if (!el.isConnected || dead || full || e.state !== 'ok') return;
        full = last; el.src = e.src; el.classList.remove('nocover');
        const bg = el.classList.contains('cv') && el.closest('.hd') && el.closest('.hd').querySelector('.bg');
        if (bg) bg.style.backgroundImage = `url('${e.src}')`;   // the drawer's blurred header uses the same picture
      };
      if (px > Covers.S && el.classList.contains('nocover')) Covers.want(u, Covers.S, 2, (e) => show(e, false));
      Covers.want(u, px, 2, (e) => {
        show(e, true);
        if (e.state !== 'ok' && n < 5) setTimeout(() => { if (el.isConnected && !dead) Covers.fill(el, n + 1); }, [3500, 5000, 10000, 20000, 40000][n]);
      });
    },
    watch(root) {
      const mo = new MutationObserver((list) => {
        for (const m of list) for (const el of m.addedNodes) {
          if (el.nodeType !== 1) continue;
          if (el.matches('img[data-cover]')) Covers.fill(el);
          for (const x of el.querySelectorAll('img[data-cover]')) Covers.fill(x);
        }
      });
      mo.observe(root, { childList: true, subtree: true });
      cleanups.push(() => mo.disconnect());
    },
  };
  api.Covers = Covers;

  // ================================================================ shared UI bits (shadow DOM)
  const IS_WIN = /Win/i.test(navigator.platform || navigator.userAgent);
  const BASE_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    ${IS_WIN ? `/* Windows: a thin floating thumb with no track, like the overlay scrollbars on macOS */
    ::-webkit-scrollbar { width: 10px; height: 10px; background: transparent; }
    ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
    ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
    ::-webkit-scrollbar-thumb { background: rgba(var(--mn-ink), .22); border-radius: 10px; border: 3px solid transparent; background-clip: padding-box; min-height: 28px; }
    ::-webkit-scrollbar-thumb:hover { background-color: rgba(var(--mn-ink), .4); }` : ''}
    .ui { font: 13px/1.5 -apple-system, "PingFang SC", "Helvetica Neue", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Yu Gothic UI", sans-serif; color: rgb(var(--mn-ink)); }
    /* our date picker */
    .mn-dp { --mn-surface: var(--mn-pop); position: fixed; z-index: 2147483400; width: 252px; padding: 10px 10px 8px; border-radius: 12px; background: var(--mn-surface);
      box-shadow: 0 10px 32px var(--mn-shade), 0 0 0 1px var(--mn-ring); font: 13px/1.4 -apple-system, "PingFang SC", "Helvetica Neue", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Yu Gothic UI", sans-serif;
      color: rgb(var(--mn-ink)); user-select: none; font-variant-numeric: tabular-nums; }
    .mn-dp .dph { display: flex; align-items: center; justify-content: space-between; margin: 0 2px 6px; }
    .mn-dp .dph b { font-weight: 600; font-size: 14px; padding: 3px 8px; border-radius: 6px; cursor: pointer; }
    .mn-dp .dph b:hover { background: rgba(var(--mn-ink),.06); }
    .mn-dp .dph button { width: 26px; height: 26px; border: none; border-radius: 7px; background: none; color: inherit; font-size: 18px; line-height: 1; cursor: pointer; }
    .mn-dp .dph button:hover { background: rgba(var(--mn-ink),.07); }
    .mn-dp .dpw, .mn-dp .dpd { display: grid; grid-template-columns: repeat(7, 1fr); text-align: center; }
    .mn-dp .dpw span { font-size: 11px; color: rgba(var(--mn-ink),.42); padding: 2px 0 4px; }
    .mn-dp .dpd span { height: 30px; line-height: 30px; margin: 1px; border-radius: 8px; cursor: pointer; }
    .mn-dp .dpd span.pad { cursor: default; }
    .mn-dp .dpd span:not(.pad):hover, .mn-dp .dpy span:hover { background: rgba(var(--mn-ink),.07); }
    .mn-dp .now { color: #fc3d49; font-weight: 600; }
    .mn-dp .on, .mn-dp .on:hover { background: #fc3d49 !important; color: #fff !important; font-weight: 600; }
    .mn-dp .dpy { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; padding: 4px 0; }
    .mn-dp .dpy span { text-align: center; padding: 9px 0; border-radius: 8px; cursor: pointer; }
    .mn-dp .dpf { display: flex; justify-content: space-between; margin-top: 6px; padding: 6px 4px 0; border-top: 1px solid rgba(var(--mn-ink),.07); font-size: 12px; }
    .mn-dp .dpf span { cursor: pointer; color: rgba(var(--mn-ink),.6); padding: 2px 6px; border-radius: 5px; }
    .mn-dp .dpf span:hover { color: #fc3d49; background: rgba(252,61,73,.08); }
    button { font: inherit; color: inherit; }
    .btn { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 10px; border-radius: 6px;
      border: none; background: transparent; cursor: pointer; color: rgba(var(--mn-ink),.7); white-space: nowrap; }
    .btn:hover { background: rgba(var(--mn-ink),.06); color: rgb(var(--mn-ink)); }
    .btn.primary { background: #fc3d49; color: #fff; border-radius: 999px; } .btn.primary:hover { background: #e8333f; }
    .btn.on { color: #fc3d49; }
    .match { height: 26px; display: inline-flex; align-items: center; padding: 0 10px; border-radius: 13px; font-size: 12px; cursor: pointer; background: rgba(var(--mn-ink),.07); color: rgba(var(--mn-ink),.7); white-space: nowrap; }
    .match:hover { background: rgba(var(--mn-ink),.12); }
    .chip { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 4px 0 10px; border-radius: 13px;
      background: rgba(var(--mn-ink),.06); color: rgb(var(--mn-ink)); cursor: pointer; white-space: nowrap; max-width: 320px; font-size: 12.5px; }
    .chip:hover { background: rgba(var(--mn-ink),.1); }
    .chip .t { overflow: hidden; text-overflow: ellipsis; } .chip b { font-weight: 400; color: rgba(var(--mn-ink),.55); }
    .chip.neg { background: rgba(var(--mn-ink),.06); color: rgb(var(--mn-ink)); }
    .chip .x { width: 18px; height: 18px; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center; opacity: .6; }
    .chip .x:hover { opacity: 1; background: rgba(0,0,0,.08); }
    .muted { color: rgba(var(--mn-ink),.55); }
    .lnk { cursor: pointer; } .lnk:hover { text-decoration: underline; }
    .totop { position: fixed; right: 30px; bottom: 100px; z-index: 2147483000; width: 42px; height: 42px; border-radius: 21px; border: none; cursor: pointer;
      background: var(--mn-glass); color: rgb(var(--mn-ink)); box-shadow: 0 2px 12px rgba(var(--mn-ink),.18); display: flex; align-items: center; justify-content: center;
      opacity: 0; transform: translateY(8px); pointer-events: none; transition: opacity .2s, transform .2s; }
    .totop.on { opacity: 1; transform: none; pointer-events: auto; }
    .totop:hover { color: #fc3d49; box-shadow: 0 4px 16px rgba(var(--mn-ink),.24); }
    input[type=text], input[type=number], textarea { width: 100%; font: inherit; color: inherit; padding: 6px 9px; border: 1px solid rgba(var(--mn-ink),.15);
      border-radius: 6px; background: var(--mn-surface); outline: none; }
    input:focus, textarea:focus { border-color: #fc3d49; box-shadow: 0 0 0 2px rgba(252,61,73,.15); }
    textarea { min-height: 72px; resize: vertical; line-height: 1.5; }
    .pop { --mn-surface: var(--mn-pop); position: fixed; z-index: 2147483200; min-width: 220px; max-width: 320px; max-height: 420px; overflow: auto; background: var(--mn-surface);
      border-radius: 10px; box-shadow: 0 0 0 1px var(--mn-ring), 0 8px 28px var(--mn-shade); padding: 6px; }
    .pop.in { animation: mn-pop-in .14s cubic-bezier(.2,.8,.3,1); transform-origin: top; }
    @keyframes mn-pop-in { from { opacity: 0; transform: translateY(-4px) scale(.985); } }
    button:focus-visible { outline: 2px solid rgba(252,61,73,.5); outline-offset: 1px; }
    @media (prefers-reduced-motion: reduce) { .pop.in { animation: none; } .drawer, .totop, .toast { transition-duration: .01s !important; } }
    /* a cover on its way, or one that could not be loaded: a quiet note instead of the browser's broken-picture mark */
    img.nocover { background: rgba(var(--mn-ink),.08) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23999' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9.5 17V6.5l8-1.5v10'/%3E%3Ccircle cx='7.5' cy='17' r='2'/%3E%3Ccircle cx='15.5' cy='15' r='2'/%3E%3C/svg%3E") center / 46% no-repeat !important; }
    .pop .item { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; cursor: pointer; }
    .pop .item:hover, .pop .item.sel { background: rgba(var(--mn-ink),.06); }
    .pop .item .n { margin-left: auto; font-size: 11px; color: rgba(var(--mn-ink),.5); }
    .pop .sec { font-size: 11px; color: rgba(var(--mn-ink),.55); padding: 6px 8px 2px; }
    .pop .sep { height: 1px; background: rgba(var(--mn-ink),.08); margin: 4px 0; }
    .pop .box { padding: 4px 4px 6px; }
    .pop .ck { width: 14px; height: 14px; border-radius: 3px; border: 1.5px solid rgba(var(--mn-ink),.3); flex: none; display: inline-flex; align-items: center; justify-content: center; font-size: 10px; color: #fff; }
    .pop .syncrow { display: flex; align-items: center; gap: 12px; padding: 8px 10px; min-width: 250px; }
    .pop .syncrow > div { flex: 1; min-width: 0; } .pop .syncrow b { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pop .syncrow .btn { flex: none; background: rgba(var(--mn-ink),.07); border-radius: 14px; padding: 0 14px; font-size: 12px; } .pop .syncrow .btn:hover { background: rgba(var(--mn-ink),.13); }
    .pop .syncrow .btn:disabled { opacity: .45; cursor: default; } .pop .syncrow .muted { font-size: 12px; margin-top: 2px; }
    .pop .pback { cursor: pointer; font-size: 18px; line-height: 1; padding: 0 8px 0 2px; color: rgba(var(--mn-ink),.5); }
    .pop .pback:hover { color: #fc3d49; }
    .pop .frows { padding: 2px 0; }
    .pop .frow { display: flex; align-items: center; gap: 8px; padding: 8px 10px; margin: 2px 4px; border-radius: 8px; cursor: pointer; background: rgba(var(--mn-ink),.035); }
    .pop .frow:hover { background: rgba(252,61,73,.07); }
    .pop .frow .fl { font-weight: 600; flex: none; }
    .pop .frow .fv { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: rgba(var(--mn-ink),.75); }
    .pop .frow .fx { color: rgba(var(--mn-ink),.45); font-size: 11px; } .pop .frow .fsep { color: rgba(var(--mn-ink),.3); margin: 0 5px; }
    .pop .frow .x { opacity: .4; padding: 0 4px; } .pop .frow .x:hover { opacity: 1; color: #fc3d49; }
    .pop .ck.on, .pop .ck.inc { background: #fc3d49; border-color: #fc3d49; }
    .pop .ck.exc { background: rgb(var(--mn-ink)); border-color: rgb(var(--mn-ink)); font-size: 13px; color: var(--mn-surface); }
    .pop .vrow.exc .vl { text-decoration: line-through; color: rgba(var(--mn-ink),.55); }
    .pop .vrow .xt { font-size: 10px; color: rgba(var(--mn-ink),.5); background: rgba(var(--mn-ink),.07); border-radius: 6px; padding: 0 5px; }
    .pop.wide { min-width: 290px; max-width: 340px; }
    .pop.smodep { min-width: 0; width: 112px; }
    /* 应用 stays in view at the bottom of long lists (歌手, 语种…) */
    .pop .pfoot { position: sticky; bottom: -6px; z-index: 2; padding: 8px 4px 6px; margin: 2px -6px -6px; padding-left: 10px; padding-right: 10px;
      background: var(--mn-surface); border-radius: 0 0 10px 10px; }
    .pop.lt .pfoot, .pop.dk .pfoot { background: transparent; backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); }
    .pop .pfoot .btn, .pop.dk .pfoot .btn, .pop.lt .pfoot .btn { display: block; width: 100%; height: 30px; border-radius: 8px; border: none; background: #fc3d49; color: #fff;
      font-size: 13px; font-weight: 500; letter-spacing: .5px; cursor: pointer; box-shadow: 0 2px 8px rgba(252,61,73,.28); transition: background .15s, transform .1s; }
    .pop .pfoot .btn:hover, .pop.dk .pfoot .btn:hover, .pop.lt .pfoot .btn:hover { background: #e8333f; }
    .pop .pfoot .btn:active { transform: scale(.98); }
    .pop.dk .btn.primary { background: #fc3d49; color: #fff; }
    .pop.pvp { min-width: 0; width: 240px; }
    .pop.pvp .list { max-height: 260px; overflow: auto; }
    .pop.colsp { min-width: 0; width: 236px; max-width: 236px; }
    .pop.batchp { min-width: 0; width: 280px; }
    .pop.batchp .bchips { display: flex; flex-wrap: wrap; gap: 5px; padding: 2px 8px 4px; max-height: 150px; overflow: auto; }
    .pop.batchp .bfoot { display: flex; gap: 6px; }
    .pop.batchp .pfoot .btn { flex: 1; width: auto; }
    .pop.batchp .pfoot .btn.ghost, .pop.dk .pfoot .btn.ghost { background: rgba(var(--mn-ink),.07); color: rgb(var(--mn-ink)); box-shadow: none; }
    .pop.batchp .pfoot .btn.ghost:hover { background: rgba(var(--mn-ink),.12); }
    .pop .pfoot .btn:disabled { opacity: .4; cursor: default; }
    .pop.colsp .item { padding-top: 5px; padding-bottom: 5px; }
    .pop.colsp .newprop .seg button { padding: 0 6px; }
    .pop .fi { width: 20px; height: 20px; border-radius: 5px; background: rgba(var(--mn-ink),.06); color: rgba(var(--mn-ink),.6); display: inline-flex;
      align-items: center; justify-content: center; font-size: 11px; flex: none; }
    .pop .phd { display: flex; align-items: center; gap: 8px; min-height: 28px; padding: 2px 8px; margin-bottom: 4px; }
    .pop .box .phd { padding: 0 4px; }
    .pop .vrow { position: relative; overflow: hidden; }
    .pop .vrow .bar { position: absolute; left: 0; top: 2px; bottom: 2px; background: rgba(var(--mn-ink),.045); border-radius: 6px; pointer-events: none; }
    .pop .vrow.inc .bar { background: rgba(252,61,73,.1); } .pop .vrow.exc .bar { background: rgba(var(--mn-ink),.08); }
    .pop .vrow { gap: 10px; min-height: 30px; }
    .pop .vrow .n { font-variant-numeric: tabular-nums; min-width: 22px; text-align: right; }
    .pop .vrow .ck { border-radius: 4px; }
    .pop input[data-in=facet-q] { background: rgba(var(--mn-ink),.05); border-color: transparent; border-radius: 8px; height: 30px; }
    .pop input[data-in=facet-q]:focus { background: var(--mn-surface); border-color: rgba(var(--mn-ink),.2); box-shadow: none; }
    .pop .vrow > *:not(.bar) { position: relative; }
    .pop .vl { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pop .pft { font-size: 11px; color: rgba(var(--mn-ink),.4); padding: 6px 8px 2px; line-height: 1.5; }
    .pop .lnk2 { color: #fc3d49; cursor: pointer; font-weight: 400; margin-left: 6px; font-size: 11px; }
    .pop .lnk2.danger { color: var(--mn-danger); margin-left: 0; font-size: 12px; }
    .pop .hist { display: flex; align-items: flex-end; gap: 2px; height: 60px; margin: 8px 2px 4px; user-select: none; cursor: pointer; }
    .pop .hb { flex: 1; min-width: 3px; background: rgba(var(--mn-ink),.12); border-radius: 2px 2px 0 0; transition: background .1s; }
    .pop .hb:hover { background: rgba(var(--mn-ink),.24); } .pop .hb.on { background: #fc3d49; } .pop .hb.on:hover { background: #e8333f; }
    .pop .hax { margin: 0 2px; }
    .pop .rin { display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 12px; }
    .pop .rin.dt input { width: 120px; }
    .pop .rin input { width: 96px; height: 30px; text-align: center; background: rgba(var(--mn-ink),.05); border-color: transparent; border-radius: 8px; font-variant-numeric: tabular-nums; }
    .pop .rin input:focus { background: var(--mn-surface); border-color: rgba(var(--mn-ink),.2); box-shadow: none; }
    .pop .rin .rdash, .pop .rin .ru { color: rgba(var(--mn-ink),.4); font-size: 12px; }
    .pop .chip2.on { background: rgba(252,61,73,.12); color: var(--mn-accent-ink); }
    .pop .hax { display: flex; justify-content: space-between; font-size: 11px; color: rgba(var(--mn-ink),.4); }
    .pop .presets { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 12px; }
    .pop .rng .presets { flex-wrap: nowrap; gap: 5px; } .pop .rng .chip2 { flex: none; white-space: nowrap; padding: 4px 9px; }
    .pop.rngp { min-width: 0; width: 352px; max-width: 352px; }
    .pop .chip2 { font-size: 12px; padding: 4px 10px; border-radius: 12px; line-height: 16px; background: rgba(var(--mn-ink),.06); cursor: pointer; }
    .pop .chip2:hover { background: rgba(var(--mn-ink),.1); }
    .pop .lsw { width: 14px; height: 3px; border-radius: 2px; flex: none; }
    .pop .crow .grip { cursor: grab; color: rgba(var(--mn-ink),.3); font-size: 11px; letter-spacing: -2px; padding: 0 2px; }
    .pop .crow.dragging { background: rgba(252,61,73,.1); }
    .pop .crow .cmore { padding: 0 4px; color: rgba(var(--mn-ink),.4); border-radius: 4px; } .pop .crow .cmore:hover { background: rgba(var(--mn-ink),.08); }
    .pop .newprop { border-top: 1px solid rgba(var(--mn-ink),.08); margin-top: 4px; padding-top: 10px; }
    .seg { display: inline-flex; background: rgba(var(--mn-ink),.06); border-radius: 6px; padding: 2px; }
    .seg button { border: none; background: none; padding: 2px 10px; border-radius: 4px; cursor: pointer; color: rgba(var(--mn-ink),.6); font-size: 12px; }
    .seg button.on { background: var(--mn-surface); color: rgb(var(--mn-ink)); box-shadow: 0 1px 2px rgba(0,0,0,.1); }
    /* like NetEase's own hint: a small dark pill in the middle of the window that fades in and out */
    .toast { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%) scale(.96); z-index: 2147483300; pointer-events: none;
      background: rgba(30,30,32,.86); color: #fff; padding: 11px 20px; border-radius: 10px; font-size: 14px; line-height: 20px; text-align: center;
      max-width: min(70vw, 520px); box-shadow: 0 6px 24px rgba(0,0,0,.18); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
      opacity: 0; visibility: hidden; transition: opacity .18s, transform .18s, visibility 0s linear .18s; }
    .toast.show { opacity: 1; visibility: visible; transform: translate(-50%, -50%) scale(1); transition: opacity .18s, transform .18s; }
    .hbar { position: fixed; height: 8px; z-index: 2147482900; display: none; }
    .hthumb { height: 8px; border-radius: 4px; background: rgba(var(--mn-ink),.22); cursor: pointer; }
    .hthumb:hover { background: rgba(var(--mn-ink),.38); }
  `;

  // A single overlay host for popovers, the drawer and toasts.
  let ovRoot = null;
  let ovDummy = null;
  function overlay() {
    if (dead) {   // a stopped (hot-reloaded) copy must not create anything visible
      if (!ovDummy) {
        ovDummy = document.createElement('div').attachShadow({ mode: 'open' });
        ovDummy.innerHTML = '<div class="ui"><div class="pops"></div><div class="drawer-wrap"><div class="drawer"></div></div><div class="toast"></div></div>';
      }
      return ovDummy;
    }
    if (ovRoot && ovRoot.host.isConnected) return ovRoot;
    const host = document.createElement('div');
    host.id = 'musicnotion-overlay';
    document.body.appendChild(host);
    for (const ev of ['keydown', 'keyup', 'keypress']) host.addEventListener(ev, (e) => e.stopPropagation());
    ovRoot = host.attachShadow({ mode: 'open' });
    ovRoot.innerHTML = `<style>${BASE_CSS}${DRAWER_CSS}${GRAPH_CSS}</style><div class="ui"><div class="pops"></div><div class="drawer-wrap"></div><div class="toast"></div></div>`;
    Covers.watch(ovRoot);
    ovRoot.addEventListener('click', (e) => Pop.onClick(e));
    // Esc also closes a menu or the drawer when the keyboard is still on NetEase's page (the graph handles its own)
    const onEsc = (e) => {
      if (e.key !== 'Escape' || dead || e.composedPath().includes(host) || (Graph.el() && Graph.el().classList.contains('open'))) return;
      if (Pop.cur) Pop.close(); else if (Drawer.el() && Drawer.el().classList.contains('open')) Drawer.close();
    };
    document.addEventListener('keydown', onEsc, true); cleanups.push(() => document.removeEventListener('keydown', onEsc, true));
    ovRoot.addEventListener('mousedown', colDragStart);
    // Chinese / Japanese input methods: while a word is being composed, the letters in the box are not text yet.
    // Don't react to them (re-rendering mid-word breaks the IME), and don't let the Enter that picks the word submit it.
    // (WebKit ends the composition just before that Enter's keydown, hence the short grace period.)
    let ime = false, imeEnd = 0;
    ovRoot.addEventListener('compositionstart', () => { ime = IME.on = true; }, true);
    ovRoot.addEventListener('compositionend', (e) => {
      ime = IME.on = false; imeEnd = Date.now();
      e.target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));   // now the word counts
    }, true);
    ovRoot.addEventListener('input', (e) => { if (ime || e.isComposing) e.stopImmediatePropagation(); }, true);
    ovRoot.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (ime || e.isComposing || e.keyCode === 229 || Date.now() - imeEnd < 120)) e.stopImmediatePropagation();
    }, true);
    ovRoot.addEventListener('input', (e) => { Pop.onInput(e); Drawer.onInput(e); });
    ovRoot.addEventListener('focusin', (e) => Drawer.onFocus(e, true));
    ovRoot.addEventListener('focusout', (e) => Drawer.onFocus(e, false));
    ovRoot.addEventListener('mousedown', (e) => { if (e.target.closest && e.target.closest('.pch')) e.preventDefault(); }, true);
    ovRoot.addEventListener('keydown', (e) => Pop.onKey(e) || Drawer.onKey(e));
    ovRoot.addEventListener('focusout', (e) => Drawer.onBlur(e));
    ovRoot.addEventListener('change', (e) => { if (e.target.dataset && e.target.dataset.pin === 'sugg-target') Drawer.suggTarget = e.target.value; });
    Drawer.bind(ovRoot);
    DatePick.bind(ovRoot);
    return ovRoot;
  }

  function toast(msg, ms = 2800) {
    const t = overlay().querySelector('.toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }
  api.toast = toast;

  // Put songs into a playlist of the user's: an existing one (pid), or a new private one (name). Songs already there are skipped.
  async function toPlaylist(ids, pid, name) {
    ids = [...new Set((ids || []).map(String))];
    if (!ids.length) return false;
    try {
      if (!pid) {
        const c = await post('/api/playlist/create', { name, privacy: '10', type: 'NORMAL' });
        pid = String((c.playlist && c.playlist.id) || c.id);
      } else {
        const p = (await rpc('get_playlists')).find((x) => String(x.id) === String(pid));
        name = p ? (p.name || '').replace(/\+/g, ' ') : '歌单';
      }
      const have = new Set((await rpc('playlist_song_ids', { id: pid }).catch(() => [])).map(String));
      const add = ids.filter((i) => !have.has(i));
      if (!add.length) { toast(`这 ${ids.length} 首已在「${name}」中`); return true; }
      for (let i = 0; i < add.length; i += 400)
        await post('/api/playlist/manipulate/tracks', { op: 'add', pid, trackIds: JSON.stringify(add.slice(i, i + 400)), imme: 'true' });
      toast(`${add.length} 首已加入「${name}」${add.length < ids.length ? `，另有 ${ids.length - add.length} 首原已在内` : ''}`);
      try { await Sync.syncOne(pid, { own: 1 }); } catch (e) { /* picked up by the next sync */ }
      return true;
    } catch (e) { toast('添加失败：' + e.message); return false; }
  }

  // ---------------------------------------------------------------- popovers
  const Pop = {
    cur: null, // {kind, anchor, ...}
    open(kind, anchor, data = {}) {
      Pop.cur = Object.assign({ kind, anchor }, data);
      Pop.render();
      setTimeout(() => document.addEventListener('mousedown', Pop.outside, true), 0);
    },
    // a condition was confirmed: back to the list of conditions if we came from there, otherwise close
    async done(pid) {
      const c = Pop.cur;
      if (c && c.back) {
        Pop.cur = { kind: 'filters', anchor: c.anchor, graph: c.graph, _pos: c._pos, _from: c._from, _ay: c._ay };
        await Filter.apply(pid); await Pop.render();
      } else { Pop.close(); await Filter.apply(pid); }
    },
    close() {
      Pop.cur = null;
      const p = ovRoot && ovRoot.querySelector('.pops');
      if (p) p.innerHTML = '';
      document.removeEventListener('mousedown', Pop.outside, true);
    },
    outside(e) {
      const path = e.composedPath();
      if (ovRoot && path.includes(ovRoot.host) && path.some((n) => n.classList && (n.classList.contains('pop') || n.classList.contains('mn-dp')))) return;
      // the bar's own buttons switch or toggle menus; the rest of the bar is blank space like anywhere else
      if (Bar.root && path.includes(Bar.root.host) && path.some((n) => n.dataset && n.dataset.act)) return;
      if (Search.root && path.includes(Search.root.host) && path.some((n) => n.tagName === 'INPUT' || n.tagName === 'BUTTON')) return;
      if (Pop.cur && Pop.cur.graph && path.some((n) => n.dataset && n.dataset.gact === 'gfilter-add')) return;   // its button toggles it
      if (Pop.cur && Pop.cur.anchor && path.includes(Pop.cur.anchor)) return;   // its own button toggles it
      if (Pop.cur && Pop.cur.kind === 'propval' && (path.includes(Pop.cur.anchor) || path.includes(Pop.cur.anchor.closest && Pop.cur.anchor.closest('.mn-td')))) return;   // its own cell toggles it
      Pop.close();
    },
    // Always open right under the button. If there isn't room below, scroll the list first
    // (the filter bar is sticky, so it ends up near the top), then size the popover to fit.
    place(el) {
      const c = Pop.cur, anchor = c.anchor;
      if (!c._pos && (!anchor || !anchor.isConnected)) { Pop.close(); return; }   // its button went away: don't float somewhere odd
      if (c._pos) {   // re-render of an open popover (e.g. 包含/排除): keep it where it is
        el.style.left = Math.max(8, Math.min(c._pos.x, window.innerWidth - el.offsetWidth - 8)) + 'px'; el.style.top = c._pos.y + 'px';
        el.style.maxHeight = Math.min(460, window.innerHeight - c._pos.y - 14) + 'px';
        return;
      }
      let r = anchor.getBoundingClientRect();
      const inBar = Bar.root && anchor.getRootNode && anchor.getRootNode() === Bar.root;
      const want = Math.min(460, el.scrollHeight + 4);
      if (inBar && !c._scrolled && window.innerHeight - r.bottom - 16 < Math.min(want, 360)) {
        c._scrolled = true;
        const sc = NCM.scrollContainer(Bar.root.host);
        if (sc) {
          const target = sc.getBoundingClientRect().top + 8;
          sc.scrollTop += Math.max(0, r.top - target);
          r = anchor.getBoundingClientRect();
        }
      }
      const w = el.offsetWidth;
      const room = window.innerHeight - r.bottom - 14;
      let y = r.bottom + 6;
      if (room < 180) { el.style.maxHeight = Math.min(460, r.top - 20) + 'px'; y = Math.max(10, r.top - Math.min(el.scrollHeight, r.top - 20) - 6); }
      else el.style.maxHeight = Math.min(460, room) + 'px';
      const rightSide = r.left + r.width / 2 > window.innerWidth / 2;
      let x = c.kind === 'propval' ? r.left + r.width / 2 - w / 2 : rightSide ? r.right - w : r.left;   // a list cell: centred under it
      x = Math.max(8, Math.min(x, window.innerWidth - w - 8));
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      c._pos = { x, y };
      c._ay = anchor.getBoundingClientRect().bottom;
    },
    // the list scrolled: move with the button it hangs from
    follow() {
      const c = Pop.cur;
      if (!c || c.graph || !c._pos) return;
      let a = c.anchor;
      if ((!a || !a.isConnected) && c._from) a = c.anchor = (Bar.root && Bar.root.querySelector(`[data-act=${c._from}]`)) || (Search.root && Search.root.querySelector(`[data-act=${c._from}]`));
      if (!a || !a.isConnected) { Pop.close(); return; }
      const r = a.getBoundingClientRect();
      if (c._ay == null) { c._ay = r.bottom; return; }
      const dy = r.bottom - c._ay;
      c._ay = r.bottom;
      if (!dy) return;
      if (r.bottom < 0 || r.top > window.innerHeight) { Pop.close(); return; }
      c._pos.y += dy;
      const el = ovRoot && ovRoot.querySelector('.pops .pop');
      if (el) el.style.top = c._pos.y + 'px';
    },
    // the list being filtered: the open playlist, or the graph's own filter
    target() { return Pop.cur && Pop.cur.graph ? Graph.filterTarget() : NCM.currentPlaylist(); },
    // fields without a column first, then the rest in the same order as the columns
    fieldsHTML(c) {
      const q = (c.fq || '').trim().toLowerCase();
      const all = FIELD_GROUPS.flatMap(([, keys]) => keys).flatMap((k) => (k === '@props' ? Props.list.map((p) => 'prop:' + p.id) : [k]))
        .filter((k) => !q || F(k).label.toLowerCase().includes(q));
      const NAT_FIELD = { album: 'album', oper: 'liked', duration: 'duration' };
      const order = colSeq().map((col) => (col.nat ? NAT_FIELD[col.nat] : col.key));
      const pos = new Map(order.map((k, i) => [k, i]));
      const free = all.filter((k) => !pos.has(k)), inCols = all.filter((k) => pos.has(k)).sort((a, b) => pos.get(a) - pos.get(b));
      const row = (k) => `<div class="item" data-act="pick-field" data-k="${k}"><span class="fi">${esc(iconOf(k))}</span>${esc(F(k).label)}</div>`;
      return [free, inCols].filter((g) => g.length).map((g) => g.map(row).join('')).join('<div class="sep"></div>');
    },
    async render() {
      const c = Pop.cur;
      if (!c) return;
      const pl = Pop.target();
      let html = '';
      c.cls = '';
      const back = c.back ? '<span class="pback" data-act="fback" title="返回所有条件">‹</span>' : '';
      if (c.kind === 'filters') {
        // every condition in one place: edit, remove, add, and how they combine
        const st = Filter.get(pl.id);
        st.conds = st.conds.filter((x) => x.field !== 'ids' || x.values.length);
        const conds = st.conds.filter((x) => Filter.hasLabel(x) || x.field === 'ids');
        if (!conds.length) {
          c.back = false;
          html = `<div class="phd"><b>筛选</b></div>` + Pop.fieldsHTML(c);
          c.wide = false;
        } else {
          html = `<div class="phd"><b>筛选</b>${conds.length > 1 ? `<span class="seg" style="margin-left:auto"><button data-act="fmatch" data-v="all" class="${st.match !== 'any' ? 'on' : ''}">同时满足</button><button data-act="fmatch" data-v="any" class="${st.match === 'any' ? 'on' : ''}">满足任一</button></span>` : ''}</div>
            <div class="frows">${conds.map((x) => {
              const i = st.conds.indexOf(x), f = F(x.field);
              const inc = (x.labels || []).join('、'), exc = (x.exclLabels || []).join('、');
              const body = x.op === 'not_in' ? `<span class="fx">不含</span> ${esc(inc)}` : `${inc ? esc(inc) : ''}${exc ? `${inc ? '<span class="fsep">·</span>' : ''}<span class="fx">不含</span> ${esc(exc)}` : ''}`;
              return `<div class="frow" data-act="fedit" data-i="${i}"><span class="fi">${esc(iconOf(x.field))}</span><span class="fl">${esc(f.label)}</span><span class="fv">${body}</span><span class="x" data-act="frm" data-i="${i}" title="删除这个条件">✕</span></div>`;
            }).join('')}</div>
            <div class="sep"></div>
            <div class="item" data-act="fadd"><span class="fi">＋</span>添加条件</div>
            <div class="item muted" data-act="fclear"><span class="fi">⌫</span>清除全部</div>`;
          c.wide = true;
        }
      } else if (c.kind === 'fields') {
        html = back + Pop.fieldsHTML(c);
        c.wide = false;
      } else if (c.kind === '__fields_old') {
        const q = (c.fq || '').trim().toLowerCase();
        const groups = FIELD_GROUPS.map(([title, keys]) => {
          const ks = keys.flatMap((k) => (k === '@props' ? Props.list.map((p) => 'prop:' + p.id) : [k]))
            .filter((k) => !q || F(k).label.toLowerCase().includes(q));
          if (!ks.length) return '';
          return `<div class="sec">${title}</div>` + ks.map((k) => `<div class="item" data-act="pick-field" data-k="${k}"><span class="fi">${esc(iconOf(k))}</span>${esc(F(k).label)}${F(k).prop ? `<span class="n">${TYPE_LABEL[F(k).prop.type]}</span>` : ''}</div>`).join('');
        }).join('');
        html = `<div class="box"><input type="text" data-in="field-q" placeholder="搜索属性…" value="${esc(c.fq || '')}"></div>${groups || '<div class="item muted">没有匹配的属性</div>'}`;
        c.wide = false;
      } else if (c.kind === 'cond') {
        const f = F(c.field);
        const cond = c.cond;
        const head = (extra = '') => `<div class="phd">${back}<span class="fi">${esc(iconOf(c.field))}</span><b>${esc(f.label)}</b>${extra}</div>`;
        if (f.kind === 'list') {
          if (!c.facets || c.facetQ !== (c.q || '')) {
            c.facetQ = c.q || '';
            try { await Filter.ensureSynced(pl.id); c.facets = await rpc('facets', { field: c.field, playlist_id: c.field === 'playlist' ? null : (pl.scopePid !== undefined ? pl.scopePid : pl.id), q: c.q || null, limit: 200 }); }
            catch (e) { c.facets = []; }
          }
          if (cond) Filter.norm(cond);
          const vals = cond ? cond.values.map(String) : [], ex = cond ? cond.excl.map(String) : [];
          const max = Math.max(1, ...c.facets.map((v) => v.n));
          const stOf = (v) => (vals.includes(String(v.value)) ? 'inc' : ex.includes(String(v.value)) ? 'exc' : '');
          const sel = c.facets.filter((v) => stOf(v));
          const rest = c.facets.filter((v) => !stOf(v));
          const row = (v) => { const s2 = stOf(v); return `<div class="item vrow ${s2}" data-act="toggle-val" data-v="${esc(v.value)}" data-l="${esc(v.label)}"><span class="bar" style="width:${Math.max(3, v.n / max * 100)}%"></span><span class="ck ${s2}">${s2 === 'inc' ? '✓' : s2 === 'exc' ? '−' : ''}</span><span class="vl">${esc(v.label)}</span>${s2 === 'exc' ? '<span class="xt">排除</span>' : ''}<span class="n">${v.n}</span></div>`; };
          html = `<div class="box">${head()}
              <input type="text" data-in="facet-q" placeholder="搜索${esc(f.label)}" value="${esc(c.q || '')}"></div>` +
            (sel.length ? `<div class="sec">已选 ${sel.length} 项 <span class="lnk2" data-act="clear-vals">清除</span></div>` + sel.map(row).join('') + (rest.length ? '<div class="sep"></div>' : '') : '') +
            (rest.length ? rest.map(row).join('') : (sel.length ? '' : `<div class="item muted">${c.field === 'tag' ? '还没有标签' : '暂无数据'}</div>`));
          c.wide = true;
        } else if (f.kind === 'range') {
          if (!c.hist) {
            try { c.hist = await rpc('histogram', { field: c.field, playlist_id: pl.scopePid !== undefined ? pl.scopePid : pl.id }); } catch (e) { c.hist = []; }
          }
          // values in display units: years for dates, plain numbers otherwise; applied as soon as they change
          const dateMode = isDateField(c.field);
          const toU = (x) => (x == null || x === '' ? null : dateMode ? String(x).slice(0, 10) : Number(x));
          if (c.lo === undefined) { const v = cond && cond.op === 'between' ? cond.values : [null, null]; c.lo = toU(v[0]); c.hi = toU(v[1]); }
          const lo = c.lo, hi = c.hi, has = lo != null || hi != null;
          const h = c.hist || [];
          const max = Math.max(1, ...h.map((b) => b.n));
          const yr = (x) => (x == null ? null : dateMode ? Number(String(x).slice(0, 4)) : x);
          const inSel = (b) => has && (lo == null || b.hi >= yr(lo)) && (hi == null || b.lo <= yr(hi));
          const bars = h.length ? `<div class="hist" data-hist>${h.map((b, i) => `<span class="hb ${inSel(b) ? 'on' : ''}" data-i="${i}" title="${c.field === 'duration' ? fmtDur(b.lo) + '–' + fmtDur(b.hi + 1) : b.lo === b.hi ? b.lo : b.lo + '–' + b.hi}：${b.n} 首" style="height:${Math.max(6, b.n / max * 100)}%"></span>`).join('')}</div>
              <div class="hax"><span>${c.field === 'duration' ? fmtDur(h[0].lo) : h[0].lo}</span><span>${c.field === 'duration' ? fmtDur(h[h.length - 1].hi + 1) : h[h.length - 1].hi}</span></div>` : '<div class="muted" style="font-size:12px;margin:6px 0">暂无数据</div>';
          let ps = [];
          if (dateMode) {
            const now = new Date().getFullYear();
            const Y = (a, b) => [a == null ? null : `${a}-01-01`, b == null ? null : `${b}-12-31`];
            ps = [['今年', ...Y(now, now)], ['去年', ...Y(now - 1, now - 1)], ['近三年', ...Y(now - 2, now)], ['20 年代', ...Y(2020, 2029)], ['10 年代', ...Y(2010, 2019)], ['更早', ...Y(null, 2009)]];
          } else if (c.field === 'bpm') ps = [['慢 <90', null, 89], ['中 90–119', 90, 119], ['快 ≥120', 120, null]];
          else if (c.field === 'play_count') ps = [['没听过', 0, 0], ['10 次以上', 10, null], ['50 次以上', 50, null]];
          else if (c.field === 'comment_count') ps = [['不到 1000', null, 999], ['1 万以上', 10000, null], ['10 万以上', 100000, null]];
          else if (c.field === 'duration') ps = [['3 分钟以内', null, 179], ['3–5 分钟', 180, 299], ['5 分钟以上', 300, null]];
          const presets = ps.length ? `<div class="presets">${ps.map(([l, a, b]) => `<span class="chip2 ${has && lo === a && hi === b ? 'on' : ''}" data-act="preset" data-lo="${a ?? ''}" data-hi="${b ?? ''}">${l}</span>`).join('')}</div>` : '';
          html = `<div class="box rng">${head(has ? '<span class="lnk2" data-act="range-clear" style="margin-left:auto">清除</span>' : '')}
            ${bars}
            <div class="rin ${dateMode ? 'dt' : ''}"><input type="text" ${dateMode ? 'data-dp' : ''} data-in="lo" placeholder="${dateMode ? '开始日期' : c.field === 'duration' ? '最短，如 3:00' : '最小'}" value="${c.field === 'duration' ? fmtDur(lo) : lo ?? ''}" title="${dateMode ? '可只写年份或年月，如 2020、2020-03' : ''}"><span class="rdash">—</span><input type="text" ${dateMode ? 'data-dp' : ''} data-in="hi" placeholder="${dateMode ? '结束日期' : c.field === 'duration' ? '最长，如 4:30' : '最大'}" value="${c.field === 'duration' ? fmtDur(hi) : hi ?? ''}"></div>
            ${presets}</div>`;
          c.wide = true; c.cls = 'rngp';
        } else if (f.kind === 'rating') {
          // pick any combination of star counts (and/or unrated)
          if (!c.rsel) {
            c.rsel = new Set();
            if (cond && cond.op === 'in') cond.values.forEach((v) => c.rsel.add(String(v)));
            else if (cond && cond.op === 'gte') for (let n = Number(cond.values[0]); n <= 5; n++) c.rsel.add(String(n));
            else if (cond && cond.op === 'none') c.rsel.add('none');
          }
          const row = (v, label) => `<div class="item" data-act="rt-toggle" data-v="${v}"><span class="ck ${c.rsel.has(v) ? 'on' : ''}">${c.rsel.has(v) ? '✓' : ''}</span>${label}</div>`;
          html = head() + [5, 4, 3, 2, 1].map((n) => row(String(n), `<span style="color:#e5a50a;letter-spacing:1px">${'★'.repeat(n)}</span><span style="color:rgba(var(--mn-ink),.18);letter-spacing:1px">${'★'.repeat(5 - n)}</span>`)).join('') +
            row('none', '<span class="muted">未评分</span>') +
            `<div class="sep"></div><div style="display:flex;gap:4px;flex-wrap:wrap;padding:4px 6px"><span class="chip2" data-act="rt-preset" data-v="4">4 星及以上</span><span class="chip2" data-act="rt-preset" data-v="3">3 星及以上</span><span class="chip2" data-act="rt-preset" data-v="rated">已评分</span></div>
`;
        } else if (f.kind === 'liked') {
          html = head() + '<div class="item" data-act="set-liked-cond" data-v="has"><span class="fi" style="color:#fc3d49">♥</span>已喜欢</div><div class="item" data-act="set-liked-cond" data-v="none"><span class="fi">♡</span>未喜欢</div>';
        } else if (f.kind === 'note') {
          html = head() + '<div class="item" data-act="set-note-cond" data-v="has">有备注</div><div class="item" data-act="set-note-cond" data-v="none">没有备注</div>';
        } else if (f.kind === 'text') {
          html = `<div class="box">${head()}
            <input type="text" data-in="text" value="${esc(cond ? cond.values[0] : '')}" placeholder="${esc(f.hint || '')}" style="margin-top:4px"></div>`;
        } else if (f.kind === 'relation') {
          html = head() + '<div class="item" data-act="set-rel-cond" data-v="has">有关联</div><div class="item" data-act="set-rel-cond" data-v="none">没有关联</div>';
        } else if (f.kind === 'auto') {
          html = head() + Object.entries(AUTO_LABEL).map(([k, l]) => `<div class="item" data-act="set-auto-cond" data-v="${k}"><span class="lsw" style="background:${EDGE_STYLE[k].color}"></span>有${l}</div>`).join('') +
            '<div class="sep"></div><div class="item" data-act="set-auto-cond" data-v="">有任意自动关联</div>';
        }
      } else if (c.kind === 'sort') {
        const st = Filter.get(pl.id).sort || {};
        html = '<div class="sec">排序</div>' + Object.entries(SORTS).map(([k, l]) => `<div class="item ${(st.field || '') === k ? 'sel' : ''}" data-act="sort" data-k="${k}">${l}${(st.field || '') === k && k ? `<span class="n" style="font-size:13px;color:rgb(var(--mn-ink))">${ARROW(st.dir)}</span>` : ''}</div>`).join('');
      } else if (c.kind === 'batch' && c.field === 'artists') {
        // 批量修改歌手: the same artist(s) on every song the list is showing now
        const n = (pl.visibleIds || []).length, v = (c.val || '').trim();
        if (!c.choices) { try { c.choices = (await rpc('facets', { field: 'artist', playlist_id: pl.scopePid !== undefined ? pl.scopePid : pl.id, limit: 300 })).map((x) => x.label); } catch (e) { c.choices = []; } }
        const q = v.toLowerCase(), picks = c.choices.filter((x) => !q || x.toLowerCase().includes(q)).slice(0, 24);
        html = `<div class="phd"><b>批量 · 歌手</b><span class="muted" style="margin-left:auto;font-weight:400">当前显示的 ${n} 首</span></div>
          <div class="box"><input type="text" data-in="batch-v" placeholder="输入或选一位歌手" value="${esc(c.val || '')}"></div>` +
          (picks.length ? `<div class="bchips">${picks.map((x) => `<span class="chip2 ${x === v ? 'on' : ''}" data-act="batch-pick" data-v="${esc(x)}">${esc(x)}</span>`).join('')}</div>` : '') +
          `<div class="item muted" style="white-space:normal;line-height:1.5;font-size:12px">只加上或去掉这一位，其他合唱歌手不变。改过的不会被同步覆盖；<span class="lnk2" data-act="batch-art-reset">全部恢复为网易云的数据</span></div>
          <div class="pfoot bfoot"><button class="btn ghost" data-act="batch-rm" ${v && n ? '' : 'disabled'}>从这 ${n} 首去掉</button><button class="btn" data-act="batch-add" ${v && n ? '' : 'disabled'}>加到这 ${n} 首</button></div>`;
        c.wide = false; c.cls = 'batchp';
      } else if (c.kind === 'batch') {
        // one tag on every song the list is showing now (so: filter first, then tag them all)
        const props = Props.list.filter((p) => p.type === 'tags' && (!c.onlyProp || String(p.id) === String(c.pid))), n = (pl.visibleIds || []).length;
        if (!props.length) {
          html = `<div class="phd"><b>批量标签</b></div><div class="item muted" style="white-space:normal;line-height:1.5">尚无标签属性，可在「列」中新建，如「情绪」「场景」。</div>
            <div class="pfoot"><button class="btn" data-act="batch-newprop">新建属性</button></div>`;
        } else {
          if (!props.some((p) => String(p.id) === String(c.pid))) { c.pid = props[0].id; c.choices = null; }
          if (!c.choices) { try { c.choices = await rpc('prop_choices', { prop_id: c.pid }); } catch (e) { c.choices = []; } }
          const v = (c.val || '').trim(), q = v.toLowerCase();
          const picks = c.choices.filter((x) => !q || x.toLowerCase().includes(q)).slice(0, 24);
          html = `<div class="phd"><b>批量 · ${esc((Props.get(c.pid) || {}).name || '')}</b><span class="muted" style="margin-left:auto;font-weight:400">当前显示的 ${n} 首</span></div>` +
            (props.length > 1 ? `<div class="seg" style="display:flex;margin:4px 6px 6px">${props.map((p) => `<button data-act="batch-prop" data-v="${p.id}" class="${String(p.id) === String(c.pid) ? 'on' : ''}" style="flex:1">${esc(p.name)}</button>`).join('')}</div>` : '') +
            `<div class="box"><input type="text" data-in="batch-v" placeholder="输入或选一个标签" value="${esc(c.val || '')}"></div>` +
            (picks.length ? `<div class="bchips">${picks.map((x) => `<span class="chip2 ${x === v ? 'on' : ''}" data-act="batch-pick" data-v="${esc(x)}">${esc(x)}</span>`).join('')}</div>` : '') +
            `<div class="pfoot bfoot"><button class="btn ghost" data-act="batch-rm" ${v && n ? '' : 'disabled'}>从这 ${n} 首移除</button><button class="btn" data-act="batch-add" ${v && n ? '' : 'disabled'}>加到这 ${n} 首</button></div>`;
        }
        c.wide = false; c.cls = 'batchp';
      } else if (c.kind === 'cols') {
        // every column in the order it appears in the list; NetEase's own (专辑 / 喜欢 / 时长) stay put but can be hidden
        html = `<div class="sec">显示的列 <span class="muted" style="font-weight:400">· 拖 ⋮⋮ 调整顺序</span></div><div class="clist">` + colSeq().map((col) => {
          if (col.nat) {
            const k = col.nat, on = colOn['nat_' + k] !== false, d = NAT_COLS.find((x) => x[0] === k);
            return `<div class="item crow" data-key="nat:${k}"><span class="grip" data-grip="nat:${k}">⋮⋮</span><span class="ck ${on ? 'on' : ''}" data-act="col-nat" data-k="${k}">${on ? '✓' : ''}</span>
              <span class="fi">${d[2]}</span><span class="vl" data-act="col-nat" data-k="${k}">${d[1]}</span></div>`;
          }
          const on = colOn[col.key] !== false && (colOn[col.key] || col.prop);
          return `<div class="item crow" data-key="${col.key}"><span class="grip" data-grip="${col.key}">⋮⋮</span><span class="ck ${on ? 'on' : ''}" data-act="col" data-k="${col.key}">${on ? '✓' : ''}</span>
            <span class="fi">${esc(iconOf(col.key === 'tags' ? 'tag' : col.key))}</span><span class="vl" data-act="col" data-k="${col.key}">${esc(col.label)}</span>
            ${col.prop ? `<span class="n">${TYPE_LABEL[col.prop.type]}</span><span class="cmore" data-act="prop-menu" data-id="${col.prop.id}" title="重命名或删除">⋯</span>` : ''}</div>`;
        }).join('') + '</div>';
        if (c.renaming) {
          const p = Props.get(c.renaming);
          html += `<div class="box newprop"><div class="sec" style="padding:0 0 6px">编辑属性</div><input type="text" data-in="prop-name" value="${esc(p ? p.name : '')}">
            <div style="display:flex;justify-content:space-between;margin-top:8px"><span class="lnk2 danger" data-act="prop-delete" data-id="${c.renaming}">删除这个属性</span>
            <span><button class="btn" data-act="prop-cancel">取消</button><button class="btn primary" data-act="prop-rename" data-id="${c.renaming}">保存</button></span></div></div>`;
        } else if (c.creating) {
          const t = c.newType || 'tags';
          html += `<div class="box newprop"><div class="sec" style="padding:0 0 6px">新建属性</div><input type="text" data-in="prop-name" placeholder="属性名" value="${esc(c.newName || '')}">
            <div class="seg" style="margin-top:8px;display:flex">${Object.entries(TYPE_LABEL).map(([k, l]) => `<button data-act="prop-type" data-v="${k}" class="${t === k ? 'on' : ''}" style="flex:1">${l}</button>`).join('')}</div>
            <div style="text-align:right;margin-top:8px"><button class="btn" data-act="prop-cancel">取消</button><button class="btn primary" data-act="prop-create">创建</button></div></div>`;
        } else {
          html += '<div class="sep"></div><div class="item" data-act="prop-new"><span class="fi">＋</span>新建属性</div><div class="item" data-act="col-reset"><span class="fi">↺</span>恢复默认列宽</div>';
        }
        c.wide = false; c.cls = 'colsp';
      } else if (c.kind === 'propval') {
        // edit one custom property of one song right in the list
        const p = Props.get(c.pid);
        if (!p) { Pop.close(); return; }
        const cur = ((meta.get(c.sid) || {}).props || {})[c.pid];
        const hd = `<div class="phd"><span class="fi">${p.type === 'tags' ? '#' : p.type === 'number' ? '№' : '◷'}</span><b>${esc(p.name)}</b></div>`;
        if (p.type === 'tags') {
          if (!c.choices) { try { c.choices = await rpc('prop_choices', { prop_id: c.pid }); } catch (e) { c.choices = []; } }
          const have = new Set(cur || []), q = (c.q || '').trim().toLowerCase();
          const list = c.choices.filter((v) => !q || v.toLowerCase().includes(q));
          const exact = q && c.choices.some((v) => v.toLowerCase() === q);
          html = `<div class="box">${hd}
            <input type="text" data-in="pv-q" placeholder="选择或新建" value="${esc(c.q || '')}"></div>
            <div class="list">${list.map((v) => `<div class="item vrow ${have.has(v) ? 'inc' : ''}" data-act="pv-toggle" data-v="${esc(v)}"><span class="ck ${have.has(v) ? 'on' : ''}">${have.has(v) ? '✓' : ''}</span><span class="vl">${esc(v)}</span></div>`).join('')}
            ${q && !exact ? `<div class="item" data-act="pv-new"><span class="fi">＋</span>新建「${esc(c.q.trim())}」</div>` : ''}
            ${!list.length && !q ? '<div class="muted" style="font-size:12px;padding:6px 10px">输入后回车新建</div>' : ''}</div>`;
        } else if (p.type === 'relation') {
          Pop.close(); Drawer.open(c.sid, c.song); return;
        } else {
          html = `<div class="box">${hd}
            <input type="text" data-in="pv-val" ${p.type === 'number' ? 'inputmode="decimal"' : 'data-dp'} placeholder="${p.type === 'number' ? '输入数字' : '日期，如 2024-05-01'}" value="${esc(cur ?? '')}">
            <div style="display:flex;justify-content:space-between;margin-top:10px">${cur != null ? '<span class="lnk2" data-act="pv-clear">清除</span>' : '<span></span>'}<button class="btn pri" data-act="pv-save">保存</button></div></div>`;
        }
        c.cls = 'pvp';
      } else if (c.kind === 'smode') {
        const cur = Search.state().mode;
        html = Object.entries(SEARCH_MODES).map(([k, l]) => `<div class="item" data-act="smode-set" data-v="${k}"><span class="ck ${cur === k ? 'on' : ''}" style="border-radius:50%">${cur === k ? '✓' : ''}</span>${l}</div>`).join('');
        c.wide = false; c.cls = 'smodep';
      } else if (c.kind === 'tolist') {
        const n = (Filter.applied[pl.id] || []).length;
        if (c.mode === 'new') {
          const st = Filter.get(pl.id), def = st.conds.filter(Filter.hasLabel).map((x) => Filter.chipText(x).replace(/^[:：]\s*/, '')).join(' · ').slice(0, 40) || pl.name;
          html = `<div class="box newprop"><div class="sec" style="padding:0 0 6px">以这 ${n} 首新建隐私歌单</div>
            <input type="text" data-in="tl-name" placeholder="歌单名" value="${esc(c.name != null ? c.name : def)}">
            <div style="text-align:right;margin-top:8px"><button class="btn primary" data-act="tl-create">新建</button></div></div>`;
        } else {
          let pls = [];
          try { pls = (await rpc('get_playlists')).filter((p) => p.own && !p.is_master && String(p.id) !== String(pl.id)); } catch (e) { /* offline */ }
          pls.sort((a, b) => (Number(b.special) === 5) - (Number(a.special) === 5));   // 我喜欢的音乐 first
          html = `<div class="sec">将这 ${n} 首加入</div>` +
            (pls.map((p) => `<div class="item" data-act="tl-add" data-v="${esc(String(p.id))}"><span class="vl" style="flex:1;overflow:hidden;text-overflow:ellipsis">${esc((p.name || '').replace(/\+/g, ' '))}</span><span class="muted" style="font-size:12px">${p.track_count ?? ''}</span></div>`).join('') ||
             '<div class="item muted">没有自己的歌单</div>');
        }
        c.wide = false;
      } else if (c.kind === 'sync') {
        let st = {};
        try { st = await rpc('stats'); } catch (e) { /* offline */ }
        let bk = {};
        try { bk = await rpc('backup_info'); } catch (e) { /* offline */ }
        // 更新 works on the list on screen; 同步 (all playlists), removals and the backup live on the 全部歌曲 page
        const ago = Sync.lastAt ? fmtAgo(Sync.lastAt) : '从未';
        const here = pl, isMaster = !!here && String(here.id) === String(Sync.masterId);
        let updAt = null;
        try { updAt = here ? await rpc('get_meta', { key: 'upd:' + here.id }) : null; } catch (e) { /* offline */ }
        const infoBusy = Sync.wiki.running || Sync.memory.running || Sync._comments, infoLeft = Sync.wiki.running ? Sync.wiki.left : Sync.memory.left;
        const updState = infoBusy ? `更新中${infoLeft ? ` · 剩 ${infoLeft} 首` : ''}` : updAt ? `${fmtAgo(updAt)}更新` : '还没更新过';
        html = (here ? `<div class="syncrow"><div><b>${esc(here.name)}</b><div class="muted">${here.trackIds.length} 首 · ${updState}</div></div>
            <button class="btn" data-act="update-here" ${Sync.updating ? 'disabled' : ''} title="语种、BPM、曲风、歌词、第一次听、播放次数、评论数，以及图谱">更新</button></div>` : '') +
          (isMaster || !here ? `<div class="syncrow"><div><b>所有歌单</b><div class="muted">${Sync.running ? `正在${esc(Sync.stage)} ${esc(Sync.detail)}` : `${ago}同步 · ${st.library ?? '–'} 首`}</div>
            ${Sync.error ? `<div style="color:var(--mn-danger);font-size:12px">上次出错：${esc(Sync.error)}</div>` : ''}</div>
            <button class="btn" data-act="sync-now" ${Sync.running ? 'disabled' : ''}>同步</button></div>
          <div class="sep"></div>
          ${Removal.pending.length ? await Pop.pendingHTML() : ''}
          ${await Pop.logHTML()}
          <div class="item" data-act="open-backup" title="数据库、表格备份和每日快照都在这里">打开数据文件夹<span class="muted" style="margin-left:auto;font-size:12px">${bk.exported_at ? fmtAgo(bk.exported_at) + '更新' : ''}</span></div>` :
          `<div class="sep"></div><div class="item" data-act="open-master">打开「全部歌曲」<span class="muted" style="margin-left:auto;font-size:12px">同步、备份</span></div>`) +
          `<div class="pft">Music Atlas v${VERSION}</div>`;
      }
      if (c.kind === 'cond')   // every condition page ends with 应用 (changes already apply as you go; this takes you back)
        html += `<div class="pfoot"><button class="btn primary" data-act="cond-ok">应用</button></div>`;
      else if (c.kind === 'filters' && c.wide)   // the list of conditions too (not before there is one): everything already applies, 应用 just closes it
        html += `<div class="pfoot"><button class="btn primary" data-act="filters-ok">应用</button></div>`;
      const wrap = overlay().querySelector('.pops');
      if (IME.on) { clearTimeout(Pop._imeR); Pop._imeR = setTimeout(() => Pop.render(), 200); return; }   // never swap the box mid-word
      // whatever is in the box right now wins over the value this render started from (keys typed while it was busy)
      const typing = Pop._typing; Pop._typing = false;   // only a re-draw caused by typing keeps the box's live text
      const fa = ovRoot.activeElement, live = typing && fa && fa.dataset && fa.dataset.in && wrap.contains(fa)
        ? { k: fa.dataset.in, v: fa.value, a: fa.selectionStart, b: fa.selectionEnd } : null;
      // re-drawing the same page keeps where it was scrolled to (ticking a column at the bottom stays at the bottom)
      const old = wrap.firstElementChild, keep = [];
      if (old && Pop._lastKind === c.kind) for (const e of [old, ...old.querySelectorAll('*')]) if (e.scrollTop > 0) keep.push([e === old ? null : e.className, e.scrollTop]);
      Pop._lastKind = c.kind;
      wrap.innerHTML = `<div class="pop ${c.wide ? 'wide' : ''} ${c.cls || ''} ${c.graph ? (Graph.dark ? 'dk' : 'lt') : ''} ${old ? '' : 'in'}">${html}</div>`;
      const el = wrap.firstElementChild;
      Pop.place(el);
      for (const [cls, top] of keep) {
        const e = cls == null ? el : [...el.querySelectorAll('*')].find((x) => x.className === cls);
        if (e) e.scrollTop = top;
      }
      if (c.kind === 'cond' && F(c.field).kind === 'range') Pop.wireHist(el);
      const same = live && el.querySelector(`input[data-in="${live.k}"]`);
      if (same) {
        same.value = live.v; same.focus({ preventScroll: true });
        try { same.setSelectionRange(live.a, live.b); } catch (e) { /* ignore */ }
        return;
      }
      const inp = el.querySelector('input');
      if (inp && c.focus !== false) { inp.focus({ preventScroll: true }); try { if (inp.type === 'text') inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) { /* ignore */ } }
    },

    async pendingHTML() {
      const ids = Removal.pending;
      const names = await rpc('song_names', { ids: ids.slice(0, 12) });
      const where = await rpc('source_playlists_of', { ids: ids.slice(0, 12), master_id: Sync.masterId });
      return `<div class="box" style="background:rgba(224,62,62,.06);border-radius:8px;margin:2px 0 6px">
        <b style="color:var(--mn-danger)">从全部歌曲中删除了 ${ids.length} 首</b>
        <div class="muted" style="font-size:12px;margin:2px 0 6px">确认后，将从所在的全部歌单中移除（「我喜欢」中的歌将取消喜欢）</div>
        <div style="font-size:12px;line-height:1.7;max-height:150px;overflow:auto">${ids.slice(0, 12).map((id) => `${esc((names[id] || {}).name || id)} <span class="muted">· ${(where[id] || []).map((p) => esc(p.name)).join('、') || '不在其他歌单中'}</span>`).join('<br>')}${ids.length > 12 ? `<br><span class="muted">……另有 ${ids.length - 12} 首</span>` : ''}</div>
        <div style="display:flex;gap:6px;margin-top:8px"><button class="btn primary" data-act="rm-confirm">全部删除</button><button class="btn" data-act="rm-restore">放回全部歌曲</button></div></div>`;
    },
    async logHTML() {
      const log = ((await rpc('get_meta', { key: 'removal_log' })) || []).slice(0, 5);
      if (!log.length) return '';
      return '<div class="sec">最近的联动删除</div>' + log.map((e, i) => {
        const what = e.songs.length === 1 ? e.songs[0].name : `${e.songs[0].name} 等 ${e.songs.length} 首`;
        return `<div class="item" style="cursor:default;font-size:12px"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(e.playlists.map((p) => p.name).join('、'))}">${esc(what)} <span class="muted">${fmtAgo(e.at)}</span></span>${e.undone ? '<span class="muted">已撤销</span>' : `<span class="lnk" data-act="rm-undo" data-i="${i}" style="color:#fc3d49;cursor:pointer">撤销</span>`}</div>`;
      }).join('') + '<div class="sep"></div>';
    },

    condTarget() {
      const c = Pop.cur, pl = Pop.target();
      const st = Filter.get(pl.id);
      if (!c.cond) { c.cond = { field: c.field, op: 'in', values: [], labels: [], excl: [], exclLabels: [] }; st.conds.push(c.cond); }
      if (F(c.field).kind === 'list') Filter.norm(c.cond);
      return { pl, st, cond: c.cond };
    },

    async onClick(e) {
      const t = e.target.closest('[data-act]');
      if (!t || !Pop.cur) return;
      const act = t.dataset.act;
      if (act === 'smode-set') { Pop.close(); Search.setMode(t.dataset.v); return; }
      if (act === 'pv-toggle' || act === 'pv-new' || act === 'pv-save' || act === 'pv-clear') { await Pop.pvApply(act, t); return; }
      const pl = Pop.target();
      if (!pl && !['sync-now', 'open-master', 'export', 'open-backup', 'col', 'col-reset', 'rm-confirm', 'rm-restore', 'rm-undo', 'prop-new', 'prop-type', 'prop-cancel', 'prop-create', 'prop-menu', 'prop-rename', 'prop-delete'].includes(act)) { Pop.close(); return; }
      try {
        const keep = () => ({ anchor: Pop.cur.anchor, graph: Pop.cur.graph, _pos: Pop.cur._pos, _from: Pop.cur._from, _ay: Pop.cur._ay });
        if (act === 'fback') { Pop.pruneEmpty(pl.id); Pop.cur = Object.assign({ kind: 'filters' }, keep()); await Pop.render(); return; }
        if (act === 'fadd') { Pop.cur = Object.assign({ kind: 'fields', back: true }, keep()); await Pop.render(); return; }
        if (act === 'fedit') {
          const cd = Filter.get(pl.id).conds[Number(t.dataset.i)];
          if (!cd || F(cd.field).kind === 'ids') return;
          Pop.cur = Object.assign({ kind: 'cond', field: cd.field, cond: cd, back: true }, keep()); await Pop.render(); return;
        }
        if (act === 'frm') { e.stopPropagation(); Filter.get(pl.id).conds.splice(Number(t.dataset.i), 1); await Filter.apply(pl.id); await Pop.render(); return; }
        if (act === 'fclear') { const st = Filter.get(pl.id); st.conds = []; st.match = 'all'; await Filter.apply(pl.id); await Pop.render(); return; }
        if (act === 'fmatch') { Filter.get(pl.id).match = t.dataset.v; await Filter.apply(pl.id); await Pop.render(); return; }
        if (act === 'pick-field') {
          const field = t.dataset.k;
          Pop.cur = Object.assign({ kind: 'cond', field, back: true }, keep());
          await Pop.render();
        } else if (act === 'toggle-val') {
          const { pl: p, cond } = Pop.condTarget();
          const v = t.dataset.v, i = cond.values.map(String).indexOf(v), j = cond.excl.map(String).indexOf(v);
          if (i >= 0) { cond.values.splice(i, 1); cond.labels.splice(i, 1); cond.excl.push(v); cond.exclLabels.push(t.dataset.l); }   // 包含 → 排除
          else if (j >= 0) { cond.excl.splice(j, 1); cond.exclLabels.splice(j, 1); }                                                    // 排除 → 取消
          else { cond.values.push(v); cond.labels.push(t.dataset.l); }                                                                  // 取消 → 包含
          Pop.pruneEmpty(p.id);
          Pop.cur.focus = false;
          await Filter.apply(p.id); await Pop.render();
        } else if (act === 'op') {
          const { pl: p, cond } = Pop.condTarget();
          cond.op = t.dataset.v;
          Pop.pruneEmpty(p.id);
          await Filter.apply(p.id); Pop.cur.focus = false; await Pop.render();
        } else if (act === 'apply-range') {
          const root = ovRoot.querySelector('.pop');
          const lo = root.querySelector('[data-in=lo]').value, hi = root.querySelector('[data-in=hi]').value;
          const any = Pop.cur.any && lo === '' && hi === '';
          const { pl: p, cond } = Pop.condTarget();
          const dm = isDateField(Pop.cur.field);
          cond.op = 'between'; cond.values = [lo === '' ? null : dm ? lo : Number(lo), hi === '' ? null : dm ? hi : Number(hi)];
          cond.labels = [any ? '有数据' : rangeLabel(lo, hi, dm)];
          if (lo === '' && hi === '' && !any) Filter.get(p.id).conds = Filter.get(p.id).conds.filter((x) => x !== cond);
          await Pop.done(p.id);
        } else if (act === 'filters-ok') {
          Pop.close();
        } else if (act === 'cond-ok') {
          await Pop.done(Pop.target().id);
        } else if (act === 'rt-toggle' || act === 'rt-preset') {
          const c = Pop.cur, v = t.dataset.v;
          if (act === 'rt-toggle') { if (c.rsel.has(v)) c.rsel.delete(v); else c.rsel.add(v); }
          else { c.rsel = new Set(); const lo = v === 'rated' ? 1 : Number(v); for (let n = lo; n <= 5; n++) c.rsel.add(String(n)); }
          // like every other filter: takes effect right away
          const { pl: p, cond } = Pop.condTarget();
          const vals = ['5', '4', '3', '2', '1', 'none'].filter((v) => c.rsel.has(v));
          if (!vals.length) Filter.get(p.id).conds = Filter.get(p.id).conds.filter((x) => x !== cond);
          else {
            cond.op = 'in'; cond.values = vals;
            const stars = vals.filter((v) => v !== 'none').map(Number);
            const run = stars.length && stars[0] === 5 && stars.every((n, i) => n === 5 - i);
            cond.labels = [(run ? (stars.length === 5 ? '已评分' : stars.length === 1 ? '★5' : `★${stars[stars.length - 1]}+`) : stars.map((n) => '★' + n).join('、')) + (vals.includes('none') ? (stars.length ? '、' : '') + '未评分' : '')];
          }
          if (!vals.length) c.cond = null;
          await Filter.apply(p.id);
          await Pop.render();
        } else if (act === 'set-rating-cond') {
          const { pl: p, cond } = Pop.condTarget();
          if (t.dataset.v === 'none') { cond.op = 'none'; cond.values = []; cond.labels = ['未评分']; }
          else { cond.op = 'gte'; cond.values = [Number(t.dataset.v)]; cond.labels = ['★' + t.dataset.v + (t.dataset.v === '5' ? '' : '+')]; }
          await Pop.done(p.id);
        } else if (act === 'set-liked-cond') {
          const { pl: p, cond } = Pop.condTarget();
          cond.op = t.dataset.v; cond.values = []; cond.labels = [t.dataset.v === 'has' ? '已喜欢' : '未喜欢'];
          await Pop.done(p.id);
        } else if (act === 'set-note-cond') {
          const { pl: p, cond } = Pop.condTarget();
          cond.op = t.dataset.v; cond.values = []; cond.labels = [t.dataset.v === 'has' ? '有备注' : '无备注'];
          await Pop.done(p.id);
        } else if (act === 'clear-vals') {
          const { pl: p, cond } = Pop.condTarget();
          cond.values = []; cond.labels = []; cond.excl = []; cond.exclLabels = [];
          Pop.pruneEmpty(p.id); Pop.cur.focus = false;
          await Filter.apply(p.id); await Pop.render();
        } else if (act === 'preset' || act === 'range-clear') {
          const c = Pop.cur, num = (v) => (v === '' || v == null ? null : isDateField(c.field) ? v : Number(v));
          const a = act === 'preset' ? num(t.dataset.lo) : null, b = act === 'preset' ? num(t.dataset.hi) : null;
          if (act === 'preset' && c.lo === a && c.hi === b) { c.lo = null; c.hi = null; } else { c.lo = a; c.hi = b; }
          await Pop.applyRange();
        } else if (act === 'hbar' || act === 'range-any') {
          const c = Pop.cur;
          if (act === 'hbar') {
            const b = c.hist[Number(t.dataset.i)];
            const dm = isDateField(c.field);
            const L = dm ? `${b.lo}-01-01` : b.lo, H = dm ? `${b.hi}-12-31` : b.hi;
            if (e.shiftKey && c.lo != null && c.hi != null) {
              if (dm) { c.lo = String(c.lo) < String(L) ? c.lo : L; c.hi = String(c.hi) > String(H) ? c.hi : H; }
              else { c.lo = Math.min(c.lo, L); c.hi = Math.max(c.hi, H); }
            } else { c.lo = L; c.hi = H; }
          } else if (act === 'preset') { const cv = (v) => v === '' ? null : isDateField(c.field) ? v : Number(v); c.lo = cv(t.dataset.lo); c.hi = cv(t.dataset.hi); }
          else { c.lo = null; c.hi = null; c.any = true; }
          c.focus = false; await Pop.render();
        } else if (act === 'set-auto-cond') {
          const { pl: p, cond } = Pop.condTarget();
          cond.op = 'has'; cond.values = t.dataset.v ? [t.dataset.v] : []; cond.labels = [t.dataset.v ? AUTO_LABEL[t.dataset.v] : '任意'];
          await Pop.done(p.id);
        } else if (act === 'prop-new') { Pop.cur.creating = true; Pop.cur.newType = 'tags'; await Pop.render(); }
        else if (act === 'prop-type') { Pop.cur.newName = ovRoot.querySelector('[data-in=prop-name]').value; Pop.cur.newType = t.dataset.v; Pop.cur.focus = true; await Pop.render(); }
        else if (act === 'prop-cancel') { Pop.cur.creating = false; Pop.cur.renaming = null; await Pop.render(); }
        else if (act === 'prop-create') {
          const name = ovRoot.querySelector('[data-in=prop-name]').value.trim();
          if (!name) { toast('请输入属性名'); return; }
          await rpc('create_prop', { name, type: Pop.cur.newType || 'tags' });
          await Props.load(); Pop.cur.creating = false; Pop.cur.newName = '';
          Cols.reset(); await Pop.render();
          toast(`已新建属性「${name}」`);
        } else if (act === 'prop-menu') { Pop.cur.renaming = t.dataset.id; await Pop.render(); }
        else if (act === 'prop-rename') {
          const name = ovRoot.querySelector('[data-in=prop-name]').value.trim();
          if (name) { await rpc('update_prop', { id: t.dataset.id, name }); await Props.load(); Cols.reset(); }
          Pop.cur.renaming = null; await Pop.render();
        } else if (act === 'prop-delete') {
          const p = Props.get(t.dataset.id);
          if (!Pop.cur.confirmDel) { Pop.cur.confirmDel = true; t.textContent = `确定删除「${p.name}」及其全部数据？再点一次确认`; return; }
          await rpc('delete_prop', { id: t.dataset.id }); await Props.load();
          Pop.cur.renaming = null; Pop.cur.confirmDel = false; Cols.reset(); await Pop.render();
        } else if (act === 'set-rel-cond') {
          const { pl: p, cond } = Pop.condTarget();
          cond.op = t.dataset.v; cond.values = []; cond.labels = [t.dataset.v === 'has' ? '有' : '无'];
          await Pop.done(p.id);
        } else if (act === 'sort') {
          const st = Filter.get(pl.id);
          const k = t.dataset.k;
          if (!k) st.sort = null;
          else if (st.sort && st.sort.field === k) st.sort = { field: k, dir: st.sort.dir === 'desc' ? 'asc' : 'desc' };
          else st.sort = { field: k, dir: ['year', 'bpm', 'rating', 'play_count', 'comment_count', 'first_listen', 'liked', 'duration'].includes(k) ? 'desc' : 'asc' };
          await Filter.apply(pl.id); Cols.header(); Pop.cur.focus = false; await Pop.render();
        } else if (act === 'sort-dir') {
          const st = Filter.get(pl.id);
          st.sort.dir = st.sort.dir === 'desc' ? 'asc' : 'desc';
          Pop.close(); await Filter.apply(pl.id);
        } else if (act === 'tl-create' || act === 'tl-add') {
          const ids = (Filter.applied[pl.id] || []).map((x) => String(x.id));
          const name = act === 'tl-create' ? ((ovRoot.querySelector('.pop [data-in=tl-name]') || {}).value || '').trim() : null;
          if (act === 'tl-create' && !name) { toast('请输入歌单名'); return; }
          Pop.close();
          await toPlaylist(ids, act === 'tl-add' ? t.dataset.v : null, name);
        } else if (act === 'col') {
          const k = t.dataset.k, col = allCols().find((x) => x.key === k);
          const visible = colOn[k] !== false && (colOn[k] || (col && col.prop));
          colOn[k] = !visible;
          rpc('set_meta', { key: 'columns', value: colOn }).catch(() => {});
          Cols.reset(); await Pop.render();
        } else if (act === 'rm-confirm') {
          Pop.close();
          if (Sync.running) { toast('正在同步，请稍候'); return; }
          Sync.running = true; try { await Removal.confirmPending(); } finally { Sync.running = false; Sync.setStage(''); }
        } else if (act === 'rm-restore') {
          Pop.close(); await Removal.restorePending();
        } else if (act === 'rm-undo') {
          Pop.close(); await Removal.undo(Number(t.dataset.i));
        } else if (act === 'batch-prop') {
          Pop.cur.pid = t.dataset.v; Pop.cur.choices = null; await Pop.render();
        } else if (act === 'batch-pick') {
          Pop.cur.val = t.dataset.v; await Pop.render();
        } else if (act === 'batch-newprop') {
          Pop.cur = { kind: 'cols', anchor: Pop.cur.anchor, _from: 'cols', creating: true, newType: 'tags' }; await Pop.render();
        } else if (((act === 'batch-add' || act === 'batch-rm') && Pop.cur.field === 'artists') || act === 'batch-art-reset') {
          const c = Pop.cur, here = NCM.currentPlaylist(), v = (c.val || '').trim();
          if (!here) return;
          const ids = (here.visibleIds || []).map(String);
          let n;
          if (act === 'batch-art-reset') { n = await rpc('batch_set_fields', { ids, fields: { artists: null } }); Sync.refreshDetails(ids); }
          else { if (!v) return; n = await rpc('batch_artist', { ids, name: v, remove: act === 'batch-rm' }); }
          for (const id of ids) meta.delete(id);
          Cols.refresh(ids);
          toast(act === 'batch-add' ? `已给 ${n} 首歌加上歌手「${v}」` : act === 'batch-rm' ? `已从 ${n} 首歌去掉歌手「${v}」` : `已把 ${n} 首歌的歌手恢复为网易云的数据`);
          c.choices = null; c.val = ''; await Pop.render();
        } else if (act === 'batch-add' || act === 'batch-rm') {
          const c = Pop.cur, here = NCM.currentPlaylist(), v = (c.val || '').trim();
          if (!here || !v) return;
          const ids = here.visibleIds || [], p = Props.get(c.pid);
          const n = await rpc('batch_prop_tag', { prop_id: c.pid, ids, value: v, remove: act === 'batch-rm' });
          for (const id of ids) meta.delete(String(id));
          Cols.refresh(ids);
          toast(act === 'batch-add' ? `已给 ${n} 首歌加上「${p ? p.name : ''}：${v}」` : `已从 ${n} 首歌移除「${v}」`);
          c.choices = null; await Pop.render();
          if (Filter.get(here.id).conds.some((x) => x.field === 'prop:' + c.pid)) Filter.apply(here.id);
        } else if (act === 'col-nat') {
          const k = 'nat_' + t.dataset.k;
          colOn[k] = colOn[k] === false;
          rpc('set_meta', { key: 'columns', value: colOn }).catch(() => {});
          Layout.update(); await Pop.render();
        } else if (act === 'col-reset') {
          colW = {}; Layout.update(); rpc('set_meta', { key: 'col_widths', value: colW }).catch(() => {}); Pop.close();
        } else if (act === 'sync-now') { Pop.close(); Sync.run({ force: true }); }
        else if (act === 'open-master') { Pop.close(); if (Sync.masterId) NCM.history().push('/playlist/' + Sync.masterId); else toast('全部歌曲尚未建立，请先同步'); }
        else if (act === 'export') { Pop.close(); const r = await rpc('export_now'); toast(`表格已更新：${r.songs} 首`); }
        else if (act === 'update-here') {
          const here = NCM.currentPlaylist();
          if (!here) return;
          Pop.close();
          await Sync.updateHere(here, false);
        }
        else if (act === 'memory-now') {
          const n = await rpc('mark_all_memory');
          Pop.close(); toast(`正在更新 ${n} 首，${Sync.eta(n)}`);
          if (Sync.wiki.running) return; Sync.runWiki();   // new songs first (language, BPM, lyrics…), then everything else
        }
        else if (act === 'open-backup') { Pop.close(); await rpc('open_data_folder').catch(() => rpc('open_backup_folder')); }
      } catch (err) { toast(err.message); }
    },

    pruneEmpty(pid) {
      const st = Filter.get(pid);
      const used = (c) => c.values.length || (c.excl && c.excl.length);
      st.conds = st.conds.filter((c) => F(c.field).kind !== 'list' || used(c));
      if (Pop.cur && Pop.cur.cond && !used(Pop.cur.cond) && F(Pop.cur.field).kind === 'list') {
        // keep the editor bound to a fresh (unsaved) condition object
        Pop.cur.cond = null;
      }
    },

    _qTimer: null,
    onInput(e) {
      const k = e.target.dataset && e.target.dataset.in;
      if (k === 'batch-v') {
        Pop.cur.val = e.target.value; Pop.cur.focusBatch = true;
        clearTimeout(Pop._qTimer);
        Pop._qTimer = setTimeout(() => { Pop._typing = true; Pop.render(); }, 150);
        return;
      }
      if (k === 'field-q') {
        Pop.cur.fq = e.target.value;
        clearTimeout(Pop._qTimer);
        Pop._qTimer = setTimeout(() => { Pop._typing = true; Pop.render(); }, 120);
        return;
      }
      if (k === 'pv-q') {
        Pop.cur.q = e.target.value;
        clearTimeout(Pop._qTimer);
        Pop._qTimer = setTimeout(() => { Pop._typing = true; Pop.render(); }, 120);
        return;
      }
      if (k === 'facet-q') {
        Pop.cur.q = e.target.value;
        clearTimeout(Pop._qTimer);
        Pop._qTimer = setTimeout(() => { Pop._typing = true; Pop.render(); }, 200);
      }
    },
    async pvApply(act, t) {
      const c = Pop.cur;
      if (!c || c.kind !== 'propval') return;
      const p = Props.get(c.pid);
      const song = c.song || { id: c.sid };
      let value;
      if (p.type === 'tags') {
        const cur = [...((((meta.get(c.sid) || {}).props) || {})[c.pid] || [])];
        if (act === 'pv-toggle') { const v = t.dataset.v; value = cur.includes(v) ? cur.filter((x) => x !== v) : cur.concat(v); }
        else {
          const add = (c.q || '').split(/[\/、,，]/).map((x) => x.trim()).filter(Boolean);
          if (!add.length) return;
          value = [...new Set(cur.concat(add))];
          c.choices = null; c.q = '';
        }
      } else {
        value = act === 'pv-clear' ? null : (ovRoot.querySelector('[data-in=pv-val]').value.trim() || null);
      }
      try { await rpc('set_prop', { song, prop_id: c.pid, value }); } catch (e) { toast(e.message); return; }
      meta.delete(String(c.sid));
      await Cols.refresh([c.sid]);
      if (Drawer.song && String(Drawer.song.id) === String(c.sid)) Drawer.reload();
      if (p.type === 'tags') { c.focus = true; await Pop.render(); } else Pop.close();
    },
    // a range condition: write c.lo / c.hi into the condition and filter right away
    async applyRange() {
      const c = Pop.cur;
      if (!c) return;
      const { pl: p, cond } = Pop.condTarget(), dm = isDateField(c.field);
      if (c.lo != null && c.hi != null && c.lo > c.hi) [c.lo, c.hi] = [c.hi, c.lo];
      if (c.lo == null && c.hi == null) { Filter.get(p.id).conds = Filter.get(p.id).conds.filter((x) => x !== cond); c.cond = null; }
      else {
        cond.op = 'between';
        cond.values = [c.lo, c.hi];
        cond.labels = [c.field === 'comment_count' ? rangeLabel(fmtCount(c.lo), fmtCount(c.hi), false) : c.field === 'duration' ? rangeLabel(fmtDur(c.lo), fmtDur(c.hi), false) : rangeLabel(cond.values[0], cond.values[1], dm)];
      }
      await Filter.apply(p.id);
      await Pop.render();
    },
    rangeFromInputs() {
      const c = Pop.cur, root = ovRoot.querySelector('.pop');
      if (!c || !root || !root.querySelector('[data-in=lo]')) return;
      const dm = isDateField(c.field);
      const val = (k) => {
        const v = root.querySelector(`[data-in=${k}]`).value.trim();
        if (v === '') return null;
        if (c.field === 'duration') {   // 3:30, or a bare number of minutes
          const mm = v.replace('：', ':').match(/^(\d+)(?::(\d{1,2}))?$/);
          return mm ? Number(mm[1]) * (mm[2] != null ? 60 : 60) + (mm[2] != null ? Number(mm[2]) : 0) : (k === 'lo' ? c.lo : c.hi);
        }
        if (!dm) return isNaN(Number(v)) ? null : Number(v);
        // 2020 / 2020-3 / 2020.3.5 / 2020年3月5日 → a full day; a bare year or month means its first (from) or last (to) day
        const m = v.replace(/[年月./]/g, '-').replace(/日/g, '').match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?-?$/);
        if (!m) return k === 'lo' ? c.lo : c.hi;
        const y = Number(m[1]), mo = m[2] ? Number(m[2]) : (k === 'lo' ? 1 : 12);
        const last = new Date(y, mo, 0).getDate();
        const d = m[3] ? Math.min(Number(m[3]), last) : (k === 'lo' ? 1 : last);
        const p2 = (n) => String(n).padStart(2, '0');
        return `${y}-${p2(mo)}-${p2(d)}`;
      };
      const lo = val('lo'), hi = val('hi');
      if (lo === c.lo && hi === c.hi) return;
      c.lo = lo; c.hi = hi;
      Pop.applyRange();
    },
    // drag across the histogram to pick a range (a click picks one bar; clicking the only picked bar clears it)
    wireHist(el) {
      const hist = el.querySelector('[data-hist]');
      el.querySelectorAll('[data-in=lo],[data-in=hi]').forEach((i) => i.addEventListener('change', () => Pop.rangeFromInputs()));
      if (!hist) return;
      const bars = [...hist.children];
      const paint = (a, b) => { const [x, y] = a < b ? [a, b] : [b, a]; bars.forEach((n, i) => n.classList.toggle('on', i >= x && i <= y)); };
      hist.addEventListener('mousedown', (e) => {
        const t = e.target.closest('.hb'); if (!t) return;
        e.preventDefault();
        const a = Number(t.dataset.i); let b = a;
        paint(a, b);
        const mv = (ev) => {
          const r = hist.getBoundingClientRect();
          const i = Math.max(0, Math.min(bars.length - 1, Math.floor((ev.clientX - r.left) / r.width * bars.length)));
          if (i !== b) { b = i; paint(a, b); }
        };
        const up = () => {
          window.removeEventListener('mousemove', mv, true); window.removeEventListener('mouseup', up, true);
          const c = Pop.cur; if (!c || !c.hist) return;
          const [x, y] = a < b ? [a, b] : [b, a];
          const dm = isDateField(c.field);
          const L = dm ? `${c.hist[x].lo}-01-01` : c.hist[x].lo, H = dm ? `${c.hist[y].hi}-12-31` : c.hist[y].hi;
          if (x === y && c.lo === L && c.hi === H) { c.lo = null; c.hi = null; } else { c.lo = L; c.hi = H; }
          Pop.applyRange();
        };
        window.addEventListener('mousemove', mv, true); window.addEventListener('mouseup', up, true);
      });
    },
    onKey(e) {
      if (e.key === 'Escape' && Pop.cur) { Pop.close(); return true; }
      const k = e.target.dataset && e.target.dataset.in;
      if (k === 'text' && e.key === 'Enter' && !e.isComposing) {
        const v = e.target.value.trim();
        const { pl, st, cond } = Pop.condTarget();
        if (!v) st.conds = st.conds.filter((x) => x !== cond);
        else { cond.op = 'contains'; cond.values = [v]; cond.labels = [v]; }
        Pop.done(pl.id);
        return true;
      }
      if ((k === 'lo' || k === 'hi') && e.key === 'Enter') { Pop.rangeFromInputs(); return true; }
      if (k === 'tl-name' && e.key === 'Enter' && !e.isComposing) { const b = ovRoot.querySelector('.pop [data-act=tl-create]'); if (b) b.click(); return true; }
      if (k === 'batch-v' && e.key === 'Enter') { const b = ovRoot.querySelector('.pop [data-act=batch-add]'); if (b && !b.disabled) b.click(); return true; }
      if (k === 'pv-q' && e.key === 'Enter' && !e.isComposing) { Pop.cur.q = e.target.value; Pop.pvApply('pv-new'); return true; }
      if (k === 'pv-val' && e.key === 'Enter') { Pop.pvApply('pv-save'); return true; }
      if (k === 'prop-name' && e.key === 'Enter' && !e.isComposing) { const b = ovRoot.querySelector('[data-act=prop-create],[data-act=prop-rename]'); if (b) b.click(); return true; }
      if (k === 'field-q' && e.key === 'Enter') { const it = ovRoot.querySelector('[data-act=pick-field]'); if (it) it.click(); return true; }
      return false;
    },
  };

  // drag ⋮⋮ in the columns popover to reorder
  function colDragStart(e) {
    const grip = e.target.closest && e.target.closest('[data-grip]');
    if (!grip) return;
    e.preventDefault();
    const list = grip.closest('.clist'), row = grip.closest('.crow');
    row.classList.add('dragging');
    const mv = (ev) => {
      const rows = [...list.querySelectorAll('.crow')].filter((r) => r !== row);
      const after = rows.find((r) => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
      if (after) list.insertBefore(row, after); else list.appendChild(row);
    };
    const up = () => {
      window.removeEventListener('mousemove', mv, true); window.removeEventListener('mouseup', up, true);
      row.classList.remove('dragging');
      colOrder = [...list.querySelectorAll('.crow')].map((r) => r.dataset.key).filter(Boolean);
      rpc('set_meta', { key: 'col_order', value: colOrder }).catch(() => {});
      Cols.reset(); Layout.update(); Pop.render();
    };
    window.addEventListener('mousemove', mv, true); window.addEventListener('mouseup', up, true);
  }

  function fmtAgo(sec) {
    const d = Math.floor(Date.now() / 1000 - sec);
    if (d < 60) return '刚刚';
    if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
    if (d < 86400) return Math.floor(d / 3600) + ' 小时前';
    return Math.floor(d / 86400) + ' 天前';
  }

  // ---------------------------------------------------------------- filter bar above every playlist
  const BAR_CSS = `
    .bar { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; padding: 4px 0 12px; min-height: 40px; }
    .bar .btn { height: 28px; font-size: 13px; }
    .bar > .btn:first-child { margin-left: -8px; }
    .bar .count { margin: 0 4px 0 6px; }
    .bar .btn svg { opacity: .8; }
    .bar .pill { background: rgba(var(--mn-ink),.05); border-radius: 14px; padding: 0 12px; margin-left: 4px; }
    .bar .pill:hover { background: rgba(var(--mn-ink),.09); }
    .bar .sp { flex: 1; }
    .bar .tl { display: inline-flex; gap: 2px; margin-left: 6px; padding-left: 8px; border-left: 1px solid rgba(var(--mn-ink),.1); }
    .bar .tl .btn { color: rgba(var(--mn-ink),.75); }
    .bar .tl .btn.ic { position: relative; width: 30px; padding: 0; justify-content: center; }
    .bar .tl .btn.ic svg { opacity: .85; }
    .bar .tl .btn.ic[data-act=tl-play] { color: #fc3d49; }
    .bar .tl .btn.ic[data-tip]:hover::after { content: attr(data-tip); position: absolute; left: 50%; top: calc(100% + 4px); transform: translateX(-50%);
      white-space: nowrap; font-size: 12px; line-height: 1; padding: 6px 8px; border-radius: 6px; background: rgba(20,20,24,.88); color: #fff; pointer-events: none; z-index: 20; }
    .bar .count { font-size: 12px; color: rgba(var(--mn-ink),.55); padding: 0 6px; }
    .bar .count b { color: rgb(var(--mn-ink)); }
    .bar .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--mn-ok); display: inline-block; }
    .bar .status:empty { display: none; }
    .bar .pill:has(.status:empty) { padding: 0 9px; }
    .bar .dot.busy { background: #e5a50a; animation: mn-pulse 1s infinite alternate; }
    .bar .dot.err { background: #e03e3e; } .bar .dot.off { background: #bbb; }
    @keyframes mn-pulse { from { opacity: .4 } to { opacity: 1 } }
    .bar .status { font-size: 12px; max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
  `;

  // ---------------------------------------------------------------- search box
  // Takes the place of NetEase's own search box above the list. One mode at a time: 标题 / 歌词 / 备注.
  const SEARCH_MODES = { title: '标题', lyric: '歌词', note: '备注' };
  const SEARCH_CSS = `
    .sb { display: inline-flex; align-items: center; box-sizing: border-box; width: 74px; height: 32px; border-radius: 80px; background: var(--mn-surface);
      border: 1px solid rgba(var(--mn-ink),.06); color: rgba(var(--mn-ink),.7); font-size: 14px; overflow: hidden; transition: width .18s ease; cursor: text; }
    .sb.open { width: 300px; border-color: rgba(var(--mn-ink),.12); }
    .sb .ic { flex: none; margin: 0 6px 0 12px; }
    .sb input { flex: 1; min-width: 0; width: auto; height: 100%; padding: 0; border: 0 !important; box-shadow: none !important; background: transparent; font-size: 14px; color: rgb(var(--mn-ink)); }
    .sb input::placeholder { color: rgba(var(--mn-ink),.7); }
    .sb .modes { display: none; flex: none; gap: 1px; margin: 0 4px; }
    .sb.open .modes { display: inline-flex; }
    .sb .modes button { height: 24px; padding: 0 8px; border: 0; border-radius: 12px; background: none; font: inherit; font-size: 12px; color: rgba(var(--mn-ink),.5); cursor: pointer; }
    .sb .modes button:hover { color: rgb(var(--mn-ink)); }
    .sb .modes button.on { background: rgba(var(--mn-ink),.07); color: rgb(var(--mn-ink)); }
    .sb .x { display: none; flex: none; width: 20px; height: 20px; margin-right: 6px; border-radius: 50%; align-items: center; justify-content: center; font-size: 10px; color: var(--mn-surface); background: rgba(var(--mn-ink),.25); cursor: pointer; }
    .sb.has .x { display: inline-flex; } .sb .x:hover { background: rgba(var(--mn-ink),.4); }
  `;
  const Search = {
    root: null,
    ensure(flow, pl) {
      if (dead) return;
      const scope = flow.closest('#page_pc_songlist') || document;
      const native = [...scope.querySelectorAll('.cmd-tabs-bar-extra .search-input, .cmd-tabs-bar-extra .mn-native-search')][0];
      if (!native || !native.parentElement) return;
      let host = native.parentElement.querySelector(':scope > #musicnotion-search');
      if (!host) {
        host = document.createElement('span');
        host.id = 'musicnotion-search';
        native.parentElement.insertBefore(host, native);
        for (const ev of ['keydown', 'keyup', 'keypress', 'input']) host.addEventListener(ev, (e) => e.stopPropagation());
        stop(host);
        Search.root = host.attachShadow({ mode: 'open' });
        Search.root.innerHTML = `<style>${BASE_CSS}${SEARCH_CSS}</style><span class="ui sb">
          <svg class="ic" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.8"/><path d="M10.6 10.6 14 14" stroke-linecap="round"/></svg>
          <input type="text" spellcheck="false" placeholder="搜索">
          <span class="modes">${Object.entries(SEARCH_MODES).map(([k, l]) => `<button data-act="smode" data-v="${k}">${l}</button>`).join('')}</span>
          <span class="x" data-act="sclear" title="清除">✕</span></span>`;
        const sb = Search.root.querySelector('.sb'), inp = Search.root.querySelector('input');
        const openUp = (on) => sb.classList.toggle('open', on || !!inp.value.trim());
        inp.addEventListener('focus', () => openUp(true));
        inp.addEventListener('blur', () => openUp(false));
        inp.addEventListener('input', (e) => { if (!e.isComposing) Search.changed(); });
        inp.addEventListener('compositionend', () => Search.changed());
        inp.addEventListener('keydown', (e) => { if (e.key === 'Escape') { inp.value = ''; Search.changed(true); inp.blur(); } else if (e.key === 'Enter') Search.changed(true); });
        // keep the focus in the box while switching mode or clearing
        sb.addEventListener('mousedown', (e) => { if (e.target !== inp) { e.preventDefault(); inp.focus(); } });
        Search.root.addEventListener('click', (e) => {
          const t = e.target.closest('[data-act]'); if (!t) return;
          if (t.dataset.act === 'sclear') { inp.value = ''; Search.changed(true); }
          if (t.dataset.act === 'smode') Search.setMode(t.dataset.v);
        });
        Search.pid = null;
        cleanups.push(() => { host.remove(); native.classList.remove('mn-native-search'); });
      } else if (!Search.root || Search.root.host !== host) Search.root = host.shadowRoot;
      native.classList.add('mn-native-search');
      if (Search.pid !== pl.id) { Search.pid = pl.id; Search.render(); }
    },
    state() { const st = Filter.get(Search.pid); if (!st.q) st.q = { mode: 'title', text: '' }; return st.q; },
    render() {
      if (!Search.root || !Search.pid) return;
      const q = Search.state();
      Search.root.querySelectorAll('.modes button').forEach((b) => b.classList.toggle('on', b.dataset.v === q.mode));
      const inp = Search.root.querySelector('input');
      if (inp.value !== q.text) inp.value = q.text || '';
      const has = !!String(q.text || '').trim(), sb = Search.root.querySelector('.sb');
      sb.classList.toggle('has', has);
      sb.classList.toggle('open', has || Search.root.activeElement === inp);
    },
    changed(now) {
      if (!Search.pid) return;
      const q = Search.state();
      q.text = Search.root.querySelector('input').value;
      const sb = Search.root.querySelector('.sb');
      sb.classList.toggle('has', !!q.text.trim());
      sb.classList.toggle('open', !!q.text.trim() || Search.root.activeElement === Search.root.querySelector('input'));
      clearTimeout(Search._t);
      const pid = Search.pid;
      Search._t = setTimeout(() => Filter.apply(pid), now ? 0 : 280);
    },
    setMode(m) {
      const q = Search.state(); q.mode = m; Search.render();
      if (q.text.trim()) Filter.apply(Search.pid);
    },
  };
  api.Search = Search;
  api.Pop = Pop; api.Theme = Theme;

  // floating ↑ button, bottom-right, once the list has been scrolled down a bit
  const ToTop = {
    el() {
      const root = overlay();
      let b = root.querySelector('.totop');
      if (!b && !dead) {
        b = document.createElement('button');
        b.className = 'totop'; b.title = '回到顶部'; b.innerHTML = '<svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 9.5 8 5l4.5 4.5"/></svg>';
        b.addEventListener('click', () => { if (Bar._sc) Bar._sc.scrollTo({ top: 0, behavior: 'smooth' }); });
        root.querySelector('.ui').appendChild(b);
      }
      return b;
    },
    // NetEase shows its own round "locate the playing song" button in the same corner; sit just above it
    native() {
      const W = window.innerWidth, H = window.innerHeight;
      for (const e of document.querySelectorAll('[class*=locat], [class*=Locat], [aria-label*=locat], [aria-label*=position], [class*=backToPlaying], [class*=current-play]')) {
        const r = e.getBoundingClientRect();
        if (r.width >= 24 && r.width <= 90 && r.right > W - 160 && r.bottom > H * 0.5 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).opacity !== '0') return r;
      }
      // fallback: any small round floating thing in the bottom-right of the page
      for (const e of document.querySelectorAll('div, button')) {
        if (e.closest('#musicnotion-overlay')) continue;
        const r = e.getBoundingClientRect();
        if (r.width < 36 || r.width > 72 || Math.abs(r.width - r.height) > 4 || r.right < W - 120 || r.bottom < H * 0.55 || r.bottom > H - 60) continue;
        const cs = getComputedStyle(e);
        if ((cs.position === 'fixed' || cs.position === 'absolute') && parseFloat(cs.borderRadius) >= r.width / 3 && cs.opacity !== '0' && cs.visibility !== 'hidden') return r;
      }
      return null;
    },
    update() {
      const sc = Bar._sc, b = ToTop.el();
      if (!b) return;
      const nat = ToTop.native();
      if (nat) { b.style.right = Math.round(window.innerWidth - nat.right + (nat.width - 42) / 2) + 'px'; b.style.bottom = Math.round(window.innerHeight - nat.top + 12) + 'px'; }
      else { b.style.right = ''; b.style.bottom = ''; }
      const show = !!(sc && sc.isConnected && Bar.host && Bar.host.isConnected && sc.scrollTop > 500 && !(Graph.el() && Graph.el().classList.contains('open')));
      b.classList.toggle('on', show);
    },
  };

  const Bar = {
    root: null,
    pid: null,
    ensure() {
      if (dead) return;
      const pl = NCM.currentPlaylist();
      const flow = NCM.flow();
      if (!pl || !flow) { Bar.pid = null; return; }
      let host = flow.querySelector(':scope > #musicnotion-bar');
      if (!host) {
        host = document.createElement('div');
        host.id = 'musicnotion-bar';
        flow.insertBefore(host, flow.firstChild);
        for (const ev of ['keydown', 'keyup', 'keypress']) host.addEventListener(ev, (e) => e.stopPropagation());
        stop(host);
        Bar.root = host.attachShadow({ mode: 'open' });
        Bar.root.innerHTML = `<style>${BASE_CSS}${BAR_CSS}</style><div class="ui bar"></div>`;
        Bar.root.addEventListener('click', Bar.onClick);
        Bar.pid = null;
      } else if (!Bar.root || Bar.root.host !== host) {
        Bar.root = host.shadowRoot;
      }
      if (Bar.pid !== pl.id) { Bar.pid = pl.id; Bar.render(); }
      Bar.stick(host);
      if (!pl.pseudo || pl.id === 'album') Search.ensure(flow, pl);
    },
    // the bar and the table header stay at the top while the list scrolls
    // follow the list's scroll container, for the back-to-top button
    stick(host) {
      let sc = host.closest('[class*=scrollCss]');
      if (!sc) for (let e = host.parentElement; e; e = e.parentElement) { if (/auto|scroll/.test(getComputedStyle(e).overflowY)) { sc = e; break; } }
      if (sc && sc !== Bar._sc) {
        if (Bar._sc) Bar._sc.removeEventListener('scroll', Bar._onScroll);
        Bar._sc = sc;
        Bar._onScroll = () => { ToTop.update(); Pop.follow(); };
        sc.addEventListener('scroll', Bar._onScroll, { passive: true });
        cleanups.push(() => sc.removeEventListener('scroll', Bar._onScroll));
      }
      Bar.host = host;
      ToTop.update();
      // v0.10–0.11 pinned the header with inline styles; clear what an older copy may have left behind
      document.querySelectorAll('.thead.mn-pin, .thead.mn-pinned').forEach((n) => { n.classList.remove('mn-pin', 'mn-pinned'); n.style.transform = ''; n.style.background = ''; });
      const h = host.offsetHeight || 44;
      if (Bar._h !== h) { Bar._h = h; document.documentElement.style.setProperty('--mn-bar-h', h + 'px'); }
      if (!Bar._bg) {
        let bg = '';
        for (let e = host.parentElement; e && !bg; e = e.parentElement) {
          const c = getComputedStyle(e).backgroundColor;
          if (c && c !== 'transparent' && !/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(c)) bg = c;
        }
        Bar._bg = bg || getComputedStyle(document.body).backgroundColor || '#f7f9fc';
        if (/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(Bar._bg)) Bar._bg = '#f7f9fc';
        document.documentElement.style.setProperty('--mn-bg', Bar._bg);
      }
    },
    render() {
      if (!Bar.root) return;
      const pl = NCM.currentPlaylist();
      if (!pl) return;
      const st = Filter.get(pl.id);
      const shown = st.conds.filter(Filter.hasLabel);
      const chips = shown.map((c) => {
        const f = F(c.field);
        const neg = c.op === 'not_in' || (!(c.labels || []).length && (c.exclLabels || []).length);
        return `<span class="chip ${neg ? 'neg' : ''}" data-act="edit-cond" data-i="${st.conds.indexOf(c)}"><span class="t"><b>${f.label}</b>${esc(Filter.chipText(c))}</span><span class="x" data-act="rm-cond" data-i="${st.conds.indexOf(c)}">×</span></span>`;
      }).join('');
      const sortLbl = st.sort && st.sort.field ? `${SORTS[st.sort.field]} ${ARROW(st.sort.dir)}` : '排序';
      const active = Filter.active(pl.id);
      Bar.root.querySelector('.bar').innerHTML = `
        <button class="btn" data-act="graph" title="歌曲关联图谱"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="4" cy="4" r="2"/><circle cx="12" cy="5" r="2"/><circle cx="7" cy="12" r="2"/><path d="M5.8 4.4l4.3.4M5 5.7l1.4 4.4M10.8 6.7l-2.7 3.8"/></svg> 图谱</button>
        <button class="btn" data-act="cols"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10M10 3v10"/></svg> 列</button>
        <button class="btn" data-act="add"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2.5 4h11M4.5 8h7M6.5 12h3"/></svg> 筛选${shown.length ? ` · ${shown.length}` : ''}</button>
        ${active && (shown.length || Filter.q(pl.id)) ? `<span class="count">${shown.length > 1 && st.match === 'any' ? '任一 · ' : ''}<b>${st.count ?? '…'}</b> / ${pl.trackIds.length} 首</span>` : ''}
        ${chips}
        ${active && (shown.length || Filter.q(pl.id)) && st.count ? `<span class="tl"><button class="btn ic" data-act="tl-play" data-tip="播放这 ${st.count} 首（替换播放列表）" aria-label="播放这 ${st.count} 首"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3.2v9.6L12.6 8z" fill="currentColor" stroke="none"/></svg></button><button class="btn ic" data-act="tl-queue" data-tip="加入播放列表" aria-label="加入播放列表"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11M2.5 8h11M2.5 12h7"/><path d="M12.5 10.5l1.8 1.5-1.8 1.5"/></svg></button><button class="btn ic" data-act="tl" data-v="new" data-tip="新建歌单" aria-label="新建歌单"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v10M3 8h10"/></svg></button><button class="btn ic" data-act="tl" data-v="add" data-tip="加入歌单" aria-label="加入歌单"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h8M2.5 8h8M2.5 12h5M12 9.5v5M9.5 12h5"/></svg></button></span>` : ''}
        <span class="sp"></span>
        <button class="btn pill" data-act="sync" title="同步与备份"><span class="dot"></span><span class="status"></span></button>`;
      Bar.root.querySelector('.bar [data-act=sync]').classList.toggle('quiet', true);
      UI.updateStatus();
    },
    onClick(e) {
      const t = e.target.closest('[data-act]');
      if (!t) return;
      const pl = NCM.currentPlaylist();
      if (!pl) return;
      const act = t.dataset.act;
      const st = Filter.get(pl.id);
      if (['add', 'cols', 'sync'].includes(act) && Pop.cur && Pop.cur._from === act && !Pop.cur.graph) { Pop.close(); return; }
      if (act === 'tl-play' || act === 'tl-queue') {
        Pop.close();
        const ids = (Filter.applied[pl.id] || []).map((x) => String(x.id));
        if (!ids.length) { toast('没有可播放的歌'); return; }
        if (act === 'tl-play') playShown(ids, pl.id); else queueSongs(ids, `筛选出的 ${ids.length} 首歌`);
        return;
      }
      if (act === 'tl') {
        const from = 'tl-' + t.dataset.v;
        if (Pop.cur && Pop.cur._from === from) { Pop.close(); return; }
        Pop.open('tolist', t, { _from: from, mode: t.dataset.v });
        return;
      }
      if (act === 'add') Pop.open('filters', t, { _from: 'add' });
      else if (act === 'clear') Filter.clear(pl.id);
      else if (act === 'match') { st.match = st.match === 'any' ? 'all' : 'any'; Filter.apply(pl.id); }
      else if (act === 'rm-cond') { e.stopPropagation(); st.conds.splice(Number(t.dataset.i), 1); Pop.close(); Filter.apply(pl.id); }
      else if (act === 'edit-cond') { const c = st.conds[Number(t.dataset.i)]; if (F(c.field).kind !== 'ids') Pop.open('cond', t, { field: c.field, cond: c, back: true }); }
      else if (act === 'sort') Pop.open('sort', t);
      else if (act === 'cols') Pop.open('cols', t, { _from: 'cols' });
      else if (act === 'sync') Pop.open('sync', t, { _from: 'sync' });
      else if (act === 'graph') { Pop.close(); Graph.open(null); }
    },
  };  api.Bar = Bar;


  const UI = {
    updateStatus() {
      if (!Bar.root) return;
      const dot = Bar.root.querySelector('.dot'), s = Bar.root.querySelector('.status');
      if (!dot) return;
      let cls = '', text = '', fresh = false;
      if (UI.online === false) { cls = 'off'; text = '未连接'; }
      else if (Sync.running) { cls = 'busy'; text = Sync.stage + (Sync.detail ? ' ' + Sync.detail : ''); }
      else if (Removal.pending.length) { cls = 'err'; text = `待确认删除 ${Removal.pending.length} 首`; }
      else if (Sync.error) { cls = 'err'; text = '同步出错'; }
      else if (Sync.wiki.running && Sync.wiki.left) { cls = 'busy'; text = `补全歌曲信息 · 剩 ${Sync.wiki.left}`; }
      else if (Sync.memory.running && Sync.memory.left > 20) { cls = 'busy'; text = `更新歌曲信息 · 剩 ${Sync.memory.left}`; }
      else if (Graph._building) { cls = 'busy'; text = '正在计算关系'; }
      else if (Sync.wiki.error && !Sync.memory.running) text = '补全已暂停';
      else {
        // is the list on screen up to date? updated today and its relations worked out → a quiet ✓
        const f = UI.fresh, here = NCM.currentPlaylist(), today = new Date(); today.setHours(0, 0, 0, 0);
        if (f && here && String(f.pid) === String(here.id)) {
          if (Sync.updating && String(Sync.updating) === String(here.id)) { cls = 'busy'; text = '正在更新'; }
          else if (f.upd && f.upd * 1000 >= today.getTime() && !f.stale) { text = ''; fresh = true; }
          else if (f.stale) text = '关系待计算';
          else text = '今日未更新';
        } else text = Sync.lastAt ? '' : '未同步';
      }
      dot.className = 'dot ' + cls;
      s.textContent = text;
      (s.parentElement || s).title = fresh ? '今日已更新' : cls === 'err' && Sync.error && !Removal.pending.length ? '同步出错：' + Sync.error + '（几分钟后会自动重试）'
        : text === '补全已暂停' ? '有些歌曲信息没有读到：' + Sync.wiki.error + '（下次同步时继续）' : '';
    },
    fresh: null,
    async checkFresh() {
      const here = NCM.currentPlaylist();
      if (!here) { UI.fresh = null; UI.updateStatus(); return; }
      try {
        const [upd, stale] = await Promise.all([rpc('get_meta', { key: 'upd:' + here.id }), rpc('auto_stale')]);
        UI.fresh = { pid: here.id, upd, stale };
      } catch (e) { UI.fresh = null; }
      UI.updateStatus();
    },
    online: null,
  };

  // ---------------------------------------------------------------- song drawer
  const DRAWER_CSS = `
    .drawer { --mn-surface: var(--mn-pop); position: fixed; top: 0; right: 0; bottom: var(--mn-player, 0px); width: 400px; z-index: 2147483100; background: var(--mn-surface); color: rgb(var(--mn-ink));
      box-shadow: -1px 0 0 var(--mn-ring), -10px 0 40px var(--mn-shade); transform: translateX(105%); transition: transform .28s cubic-bezier(.22,.8,.24,1); display: flex; flex-direction: column; overflow: hidden; }
    .drawer.open { transform: none; }
    /* header: the song's cover, blurred, like NetEase's song page */
    .drawer .hd { position: relative; padding: 22px 20px 18px; color: #fff; flex: none; overflow: hidden; background: #3a3f4b; }
    .drawer .hd .bg { position: absolute; inset: -60px; background-size: cover; background-position: center; filter: blur(40px) saturate(1.3); transform: scale(1.1); }
    .drawer .hd::after { content: ''; position: absolute; inset: 0; background: linear-gradient(rgba(10,12,18,.35), rgba(10,12,18,.55)); }
    .drawer .hd > *:not(.bg) { position: relative; z-index: 1; }
    .drawer .hd .top { display: flex; gap: 16px; align-items: flex-end; }
    .drawer .hd .cv { width: 104px; height: 104px; border-radius: 12px; object-fit: cover; flex: none; box-shadow: 0 8px 24px rgba(0,0,0,.3); background: rgba(255,255,255,.15); }
    .drawer .hd h2 { font-size: 20px; font-weight: 700; margin: 0 0 6px; line-height: 1.3; word-break: break-word; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .drawer .hd .sub { font-size: 13px; color: rgba(255,255,255,.82); line-height: 1.5; }
    .drawer .hd .sub .lnk:hover { color: #fff; }
    .drawer .hd .al { font-size: 12px; color: rgba(255,255,255,.6); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .drawer .hd .acts { display: flex; gap: 8px; margin-top: 16px; align-items: center; }
    .drawer .hd .hb { height: 32px; padding: 0 14px; border: none; border-radius: 16px; background: rgba(255,255,255,.18); color: #fff; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
    .drawer .hd .hb:hover { background: rgba(255,255,255,.28); }
    .drawer .hd .hb.primary { background: #fc3d49; } .drawer .hd .hb.primary:hover { background: #e8333f; }
    .drawer .hd .close { position: absolute; right: 14px; top: 14px; width: 28px; height: 28px; border-radius: 14px; border: none; background: rgba(255,255,255,.18); color: #fff; cursor: pointer; z-index: 2; }
    .drawer .hd .close:hover { background: rgba(255,255,255,.3); }
    .drawer .stars { display: inline-flex; margin-left: auto; }
    .drawer .stars span { font-size: 18px; cursor: pointer; color: rgba(255,255,255,.3); padding-left: 2px; transition: transform .1s; } .stars span.on { color: #ffcf3f; }
    .drawer .stars span:hover { transform: scale(1.15); }
    .drawer .bd { flex: 1; overflow: auto; padding: 6px 20px 30px; }
    .drawer .sec { margin-top: 20px; }
    .drawer .sec > .st { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; }
    .drawer .sec > .st h3 { font-size: 14px; font-weight: 600; margin: 0; color: rgb(var(--mn-ink)); }
    .drawer .sec > .st .n { font-size: 12px; color: rgba(var(--mn-ink),.4); }
    .drawer .sec > .st .act { margin-left: auto; font-size: 12px; color: rgba(var(--mn-ink),.5); cursor: pointer; }
    .drawer .sec > .st .act:hover { color: #fc3d49; }
    .drawer .sec > .st .tip { font-size: 11px; color: rgba(var(--mn-ink),.4); }
    .drawer h3 { font-size: 14px; font-weight: 600; margin: 0; }
    .drawer .tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .drawer .tile { background: rgba(var(--mn-ink),.04); border-radius: 10px; padding: 8px 12px; min-width: 0; }
    .drawer .tile.w { grid-column: span 2; }
    .drawer .tile .k { font-size: 11px; color: rgba(var(--mn-ink),.55); margin-bottom: 3px; }
    .drawer .tile .k .ed { color: #fc3d49; }
    .drawer .tile .v { font-size: 14px; line-height: 1.6; }
    .drawer .tile .v .muted { font-size: 13px; }
    .drawer .props { display: grid; grid-template-columns: 76px 1fr; row-gap: 8px; column-gap: 8px; font-size: 13px; align-items: center; }
    .drawer .props .k { color: rgba(var(--mn-ink),.5); }
    .drawer .props .v .lnk, .drawer .lnk { cursor: pointer; } .lnk:hover { text-decoration: underline; }
    .drawer .tagv { display: inline-block; cursor: pointer; margin-right: 8px; border-bottom: 1px dashed transparent; }
    .drawer .tagv:hover { color: #fc3d49; border-bottom-color: rgba(252,61,73,.5); }
    .drawer .pchoices[hidden], .drawer .pch[hidden] { display: none; }
    /* used values under a tag box: a drop-down list */
    .drawer .props .v, .drawer .artv { position: relative; }
    .drawer .artv { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
    .drawer .pchoices { position: absolute; left: 0; top: calc(100% + 4px); z-index: 20; min-width: 200px; max-width: 100%; max-height: 220px; overflow: auto;
      padding: 4px; border-radius: 10px; background: var(--mn-surface); box-shadow: 0 8px 28px var(--mn-shade), 0 0 0 1px var(--mn-ring); }
    .drawer .pch { display: block; padding: 6px 10px; border-radius: 6px; font-size: 13px; color: rgb(var(--mn-ink)); cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .drawer .pch:hover { background: rgba(var(--mn-ink),.07); }
    .drawer .pill { display: inline-flex; align-items: center; gap: 2px; height: 26px; padding: 0 6px 0 11px; margin: 0 6px 6px 0; border-radius: 13px;
      background: rgba(252,61,73,.08); color: var(--mn-accent-ink); font-size: 12px; }
    .drawer .pill .x { cursor: pointer; padding: 0 4px; opacity: .5; } .pill .x:hover { opacity: 1; }
    .drawer .addin { border: none !important; background: rgba(var(--mn-ink),.05) !important; border-radius: 13px !important; height: 26px; padding: 0 12px !important; font-size: 12px !important; width: 140px !important; }
    .drawer .addin:focus { background: var(--mn-surface) !important; box-shadow: 0 0 0 1px rgba(252,61,73,.4) !important; width: 200px !important; }
    .drawer textarea.note { border: none !important; background: rgba(var(--mn-ink),.04) !important; border-radius: 10px !important; padding: 10px 12px !important; min-height: 64px; line-height: 1.6; resize: vertical; }
    .drawer .nt + .nt { margin-top: 10px; }
    .drawer .ntime { font-size: 11px; color: rgba(var(--mn-ink),.45); margin: 0 0 4px 2px; }
    .drawer .addnote { margin-top: 8px; border: none; background: none; padding: 4px 2px; font-size: 12px; color: rgba(var(--mn-ink),.55); cursor: pointer; }
    .drawer .addnote:hover { color: rgb(var(--mn-ink)); }
    .drawer textarea.note:focus { background: var(--mn-surface) !important; box-shadow: 0 0 0 1px rgba(252,61,73,.35) !important; }
    .drawer .wide { width: 100%; border: none !important; background: rgba(var(--mn-ink),.05) !important; border-radius: 16px !important; height: 32px; padding: 0 14px !important; font-size: 12px !important; margin-top: 6px; }
    .drawer .wide:focus { background: var(--mn-surface) !important; box-shadow: 0 0 0 1px rgba(252,61,73,.4) !important; }
    .drawer .list .it { display: flex; align-items: center; gap: 10px; padding: 6px 8px; margin: 0 -8px; border-radius: 10px; cursor: pointer; min-height: 30px; }
    .drawer .list .it:hover { background: rgba(var(--mn-ink),.05); }
    .drawer .list .it .cvs, .drawer .list .it .ph { width: 38px; height: 38px; border-radius: 8px; object-fit: cover; flex: none; background: rgba(var(--mn-ink),.07); }
    .drawer .list .it .m { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
    .drawer .list .it .m .a { display: block; font-size: 11px; color: rgba(var(--mn-ink),.5); overflow: hidden; text-overflow: ellipsis; }
    .drawer .list .it .x { opacity: 0; width: 24px; height: 24px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; color: rgba(var(--mn-ink),.5); flex: none; }
    .drawer .list .it:hover .x { opacity: 1; } .list .it .x:hover { background: rgba(var(--mn-ink),.08); color: rgb(var(--mn-ink)); }
    .drawer .list .it .pos { font-size: 11px; color: rgba(var(--mn-ink),.4); flex: none; }
    /* under a note: 保存 while there is something to save, then a quiet tick that fades away */
    .drawer .nfoot { display: flex; align-items: center; justify-content: flex-end; height: 0; opacity: 0; overflow: hidden; transition: height .18s ease, opacity .18s ease; }
    .drawer .nt.dirty .nfoot, .drawer .nt.done .nfoot { height: 36px; opacity: 1; }
    .drawer .nsave { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 14px; border: none; border-radius: 13px; font-size: 12px; line-height: 1; cursor: pointer;
      background: #fc3d49; color: #fff; transition: background .18s ease, color .18s ease; }
    .drawer .nsave:hover { background: #e8333f; }
    .drawer .nsave svg { display: none; }
    .drawer .nt:not(.dirty) .nsave { background: rgba(var(--mn-ink),.06); color: rgba(var(--mn-ink),.6); pointer-events: none; }
    .drawer .nt:not(.dirty) .nsave svg { display: block; }
    .drawer .hint { font-size: 11px; color: rgba(var(--mn-ink),.45); margin-top: 6px; line-height: 1.6; }
    .drawer .badge { font-size: 10px; padding: 1px 6px; border-radius: 8px; background: rgba(252,61,73,.08); color: var(--mn-accent-ink); margin-left: 6px; }
    .drawer .pprops { align-items: center; }
    .drawer .inl { border: none !important; background: rgba(var(--mn-ink),.05) !important; padding: 0 10px !important; height: 26px; border-radius: 13px !important; width: auto !important; min-width: 80px; font-size: 12px !important; }
    .drawer .inl:focus { background: var(--mn-surface) !important; box-shadow: 0 0 0 1px rgba(252,61,73,.4) !important; }
    .drawer .inl.num { width: 130px !important; }
    .drawer .sugg .m { white-space: normal !important; }
    .drawer .sugg .kb { display: inline-flex; align-items: center; gap: 3px; font-size: 11px; color: rgba(var(--mn-ink),.55); margin-right: 8px; }
    .drawer .sugg .kb i { width: 10px; height: 3px; border-radius: 2px; display: inline-block; }
    .drawer .sugg .kb b { color: var(--mn-accent-ink); font-weight: 600; }
    .drawer .sugg .x { opacity: 0 !important; }
    .drawer .sugg .it:hover .x { opacity: .6 !important; }
    .drawer .sugg .x.add { opacity: 1 !important; color: #fc3d49; font-size: 16px; }
    .drawer .sugg .x.add:hover { background: rgba(252,61,73,.1) !important; color: var(--mn-accent-ink) !important; }
    .drawer .lyr { font-size: 13px; line-height: 1.8; background: rgba(var(--mn-ink),.04); border-radius: 10px; padding: 8px 12px; }
    .drawer select { font: inherit; font-size: 12px; border: none; border-radius: 12px; padding: 2px 8px; background: rgba(var(--mn-ink),.06); }
  `;

  const Drawer = {
    song: null, ref: null, relQ: '', relRes: [], tags: [],
    bind(root) { root.querySelector('.drawer-wrap').innerHTML = '<div class="drawer"></div>'; },
    el() { return overlay().querySelector('.drawer'); },
    async open(id, ref) {
      const ge = Graph.el && Graph.el();
      if (ge && ge.classList.contains('open') && Graph.compact()) return;   // no room for the drawer beside a narrow graph
      Drawer.editing = false;
      Drawer.ref = ref || (Drawer.ref && Drawer.ref.id === String(id) ? Drawer.ref : { id: String(id) });
      Drawer.relQ = ''; Drawer.relRes = [];
      try {
        Drawer.song = await rpc('get_song', { id });
        Drawer.tags = await rpc('list_tags');
        await Drawer.loadChoices();
      } catch (e) { toast(e.message); return; }
      if (!Drawer.song.name && ref) Object.assign(Drawer.song, { name: ref.name, artists: ref.artists, album: ref.album });
      if (Drawer.song.name && !Drawer.ref.name) Drawer.ref = { id: Drawer.song.id, name: Drawer.song.name, artists: Drawer.song.artists, album: Drawer.song.album };
      Drawer.lyricHits = [];
      const pl = NCM.currentPlaylist();
      const lq = pl && Filter.lyricQ(pl.id);
      if (lq) { try { Drawer.lyricHits = await rpc('lyric_lines', { id, q: lq, limit: 4 }); } catch (e) { /* ignore */ } }
      Drawer.render();
      Drawer.loadSuggestions();
      const gOpen = overlay().querySelector('.graph.open');
      if (!gOpen) measurePlayer();
      Drawer.el().classList.add('open');
      Graph.positionCard();
      setTimeout(() => document.addEventListener('mousedown', Drawer.outside, true), 0);
    },
    close() {
      for (const t of Drawer.el().querySelectorAll('.nt.dirty textarea')) Drawer.saveNote(t);   // Esc leaves the box without a blur
      Drawer.el().classList.remove('open'); document.removeEventListener('mousedown', Drawer.outside, true); Graph.positionCard(); },
    outside(e) {
      const path = e.composedPath();
      if (path.includes(ovRoot.host)) return;
      if (path.some((n) => n.classList && n.classList.contains('td-title'))) return;   // the title cell toggles the drawer itself
      // a value in a column that does something (filter, rating, tags) keeps the drawer; an empty cell is blank space
      if (path.some((n) => n.classList && (n.classList.contains('mn-a') || n.classList.contains('mn-go') || n.classList.contains('mn-stars') || n.classList.contains('mn-tags') || n.classList.contains('mn-rs')))) return;
      // clicking another song in the list shows that song instead of closing
      const row = path.find((n) => n.matches && n.matches('div.tr[data-index], .tbody div.tr'));
      const id = row && NCM.songIdOfRow(row);
      if (id) { if (!Drawer.song || String(Drawer.song.id) !== String(id)) Drawer.open(id, null); return; }
      Drawer.close();
    },
    // a tags property: clicking into its input lists the values used before; typing narrows them down
    onInput(e) {
      const t = e.target;
      if (t.dataset && t.dataset.in === 'note') { Drawer.noteState(t, Drawer.noteChanged(t) ? 'dirty' : ''); return; }
      if (!t.dataset || (t.dataset.pin !== 'tags' && t.dataset.pin !== 'art')) return;
      const box = Drawer.el().querySelector(`.pchoices[data-for="${t.dataset.pid}"]`);
      if (!box) return;
      const q = t.value.trim().toLowerCase();
      let shown = 0;
      for (const ch of box.children) {
        const ok = shown < (q ? 12 : 30) && (!q || ch.dataset.v.toLowerCase().includes(q));
        ch.hidden = !ok; if (ok) shown++;
      }
      box.hidden = !shown;
    },
    onFocus(e, on) {
      const t = e.target;
      if (!t.dataset || (t.dataset.pin !== 'tags' && t.dataset.pin !== 'art')) return;
      if (on) { Drawer.onInput(e); return; }
      setTimeout(() => {   // leave the list up while a choice is being clicked
        const box = Drawer.el() && Drawer.el().querySelector(`.pchoices[data-for="${t.dataset.pid}"]`);
        if (box && ovRoot.activeElement !== t && (ovRoot.activeElement || document.activeElement) !== t) box.hidden = true;
      }, 160);
    },
    // values already used for each tags property, offered under its input so they needn't be typed again
    async loadChoices() {
      Drawer.choices = {};
      try { if (!Drawer._arts || Date.now() - Drawer._artsAt > 300000) { Drawer._arts = (await rpc('facets', { field: 'artist', playlist_id: null, limit: 3000 })).map((x) => x.label); Drawer._artsAt = Date.now(); } } catch (e) { Drawer._arts = Drawer._arts || []; }
      Drawer.choices.artist = Drawer._arts;
      for (const p of Props.list || []) {
        if (p.type !== 'tags') continue;
        try { Drawer.choices[p.id] = await rpc('prop_choices', { prop_id: p.id }); } catch (e) { Drawer.choices[p.id] = []; }
      }
    },
    async reload() {
      Drawer.song = Object.assign(await rpc('get_song', { id: Drawer.song.id }), { name: Drawer.song.name || Drawer.ref.name });
      Drawer.tags = await rpc('list_tags');
      await Drawer.loadChoices();
      Drawer.render();
      Drawer.loadSuggestions();
      Cols.refresh([Drawer.song.id]);
    },
    // re-draw without losing what's being typed: keep the focused box's text and cursor, and wait while a word is being composed
    render() {
      if (IME.on) { clearTimeout(Drawer._imeR); Drawer._imeR = setTimeout(() => Drawer.render(), 200); return; }
      const d = Drawer.el(), fa = ovRoot.activeElement;
      const key = (x) => x && x.dataset && (x.dataset.in ? `[data-in="${x.dataset.in}"]` : x.dataset.pin ? `[data-pin="${x.dataset.pin}"][data-pid="${x.dataset.pid}"]` : x.dataset.ed ? `[data-ed="${x.dataset.ed}"]` : null);
      const live = fa && d && d.contains(fa) && /^(INPUT|TEXTAREA)$/.test(fa.tagName) && key(fa) ? { q: key(fa), v: fa.value, a: fa.selectionStart, b: fa.selectionEnd } : null;
      Drawer._render();
      if (live) {
        const same = Drawer.el().querySelector(live.q);
        if (same) { same.value = live.v; same.focus({ preventScroll: true }); try { same.setSelectionRange(live.a, live.b); } catch (e) { /* ignore */ } }
      }
    },
    _render() {
      const s = Drawer.song;
      const r = s.rating || 0;
      const have = new Set(s.tags.map((t) => t.name));
      const artists = (s.artist_list && s.artist_list.length ? s.artist_list : (s.artists || '').split(' / ').filter(Boolean));
      const mark = (col) => (s[col] != null ? '<span class="ed" title="手动修改过"> · 已改</span>' : '');
      const link = (field, v, label) => `<span class="tagv" data-act="filter" data-f="${field}" data-v="${esc(v)}" data-l="${esc(label || v)}" title="在当前歌单筛选">${esc(label || v)}</span>`;
      const none = '<span class="muted">未知</span>';
      const tile = (k, v, wide) => `<div class="tile ${wide ? 'w' : ''}"><div class="k">${k}</div><div class="v">${v}</div></div>`;
      const cover = s.cover_url || '', now = cover && (Covers.entry(cover, 300).src || Covers.entry(cover, Covers.S).src);
      const songRow = (x, extra) => `<div class="it" data-act="jump" data-id="${x.id}">
          ${x.cover ? Covers.html(x.cover, Covers.S, 'cvs') : '<span class="ph"></span>'}
          <span class="m">${esc(x.name || x.id)}<span class="a">${esc(x.artists || '')}</span></span>${extra || ''}</div>`;
      const pls = s.playlists.filter((p) => !p.is_master).map((p) => `<div class="it" data-act="jump-in" data-pl="${p.playlist_id}"><span class="m">${esc((p.name || p.playlist_id).replace(/\+/g, ' '))}</span><span class="pos">第 ${p.position + 1} 首</span></div>`).join('')
        || '<div class="muted" style="font-size:12px">无</div>';
      Drawer.el().innerHTML = `
        <div class="hd">
          ${cover ? `<div class="bg"${now ? ` style="background-image:url('${esc(now)}')"` : ''}></div>` : ''}
          <button class="close" data-act="close" title="关闭">✕</button>
          <div class="top">
            ${cover ? Covers.html(cover, 300, 'cv') : '<span class="cv"></span>'}
            <div style="min-width:0;flex:1;padding-right:20px"><h2>${esc(s.name || s.id)}</h2>
              <div class="sub">${artists.map((a) => `<span class="lnk" data-act="filter" data-f="artist" data-v="${esc(a)}" title="筛选这位歌手">${esc(a)}</span>`).join(' / ')}</div>
              ${s.album ? `<div class="al">专辑：<span class="lnk" data-act="filter" data-f="album" data-v="${esc(s.album)}" title="筛选这张专辑">${esc(s.album)}</span></div>` : ''}
            </div></div>
          <div class="acts">
            <button class="hb primary" data-act="play">▶ 播放</button><button class="hb" data-act="locate">定位</button><button class="hb" data-act="graph">图谱</button>
            <div class="stars" title="评分">${[1, 2, 3, 4, 5].map((n) => `<span data-act="rate" data-v="${n}" class="${n <= r ? 'on' : ''}">★</span>`).join('')}</div>
          </div>
        </div>
        <div class="bd">
          <div class="sec"><div class="st"><h3>信息</h3>${Drawer.editing ? '' : '<span class="act" data-act="edit-fields">✎ 修改</span>'}</div>
          ${Drawer.editing ? Drawer.editHTML(s) : `<div class="tiles">
            ${tile('发行日期' + mark('user_release'), s.release ? fmtDay(s.release) : none)}
            ${tile('语种' + mark('user_language'), (s.language_list || []).length ? s.language_list.map((g) => link('language', g)).join('') : none)}
            ${tile('BPM' + mark('user_bpm'), s.bpm ? esc(s.bpm) : none)}
            ${tile('累计播放', s.play_count != null ? `${s.play_count} 次` : none)}
            ${tile('评论数', s.comment_count != null ? `<span title="${s.comment_count}">${fmtCount(s.comment_count)}</span>` : none)}
            ${tile('第一次听', s.first_listen ? fmtDay(s.first_listen) : none)}
            ${tile('收藏时间', s.fav ? fmtDay(s.fav) : none)}
            ${tile('曲风' + mark('user_genres'), (s.genre_list || []).length ? s.genre_list.map((g) => link('genre', g)).join('') : none)}
            ${(s.rectag_list || []).length ? tile('推荐标签', s.rectag_list.map((g) => link('rectag', g)).join(''), true) : ''}
          </div>`}</div>
          ${Drawer.propsHTML(s)}
          <div class="sec"><div class="st"><h3>备注</h3></div>
            ${Drawer.notesHTML(s)}</div>
          ${Drawer.lyricHits && Drawer.lyricHits.length ? `<div class="sec"><div class="st"><h3>歌词匹配</h3></div><div class="lyr">${Drawer.lyricHits.map((l) => esc(l)).join('<br>')}</div></div>` : ''}
          ${Drawer.relPropsHTML(s)}
          <div class="sec"><div class="st"><h3>可能相关</h3></div>
            <div class="sugg list"><div class="muted" style="font-size:12px">计算中…</div></div></div>
          <div class="sec"><div class="st"><h3>所在歌单</h3><span class="n">${s.playlists.filter((p) => !p.is_master).length}</span></div>
            <div class="list">${pls}</div></div>
        </div>`;
    },
    propsHTML(s) {
      const ps = Props.list.filter((p) => p.type !== 'relation');
      if (!ps.length) return '';
      const vals = s.props || {};
      return '<div class="sec"><div class="st"><h3>属性</h3></div><div class="props pprops">' + ps.map((p) => {
        const v = vals[String(p.id)];
        let ed;
        if (p.type === 'tags') ed = `${(v || []).map((x) => `<span class="pill"><span class="lnk" data-act="filter" data-f="prop:${p.id}" data-v="${esc(x)}">${esc(x)}</span><span class="x" data-act="ptag-rm" data-pid="${p.id}" data-v="${esc(x)}">×</span></span>`).join('')}<input type="text" class="inl" data-pin="tags" data-pid="${p.id}" placeholder="添加…">` +
          (() => { const have = new Set(v || []); const more = ((Drawer.choices || {})[p.id] || []).filter((x) => !have.has(x)).slice(0, 60);
            return more.length ? `<div class="pchoices" data-for="${p.id}" hidden>${more.map((x) => `<span class="pch" data-act="ptag-add" data-pid="${p.id}" data-v="${esc(x)}" hidden>${esc(x)}</span>`).join('')}</div>` : ''; })();
        else if (['date', 'year'].includes(p.type)) ed = `<input type="text" data-dp placeholder="选择日期" class="inl num" data-pin="num" data-pid="${p.id}" value="${/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : ''}">${v && !/^\d{4}-\d{2}-\d{2}$/.test(v) ? `<span class="muted" style="font-size:12px;margin-left:6px">${esc(v)}</span>` : ''}`;
        else ed = `<input type="number" class="inl num" data-pin="num" data-pid="${p.id}" value="${v ?? ''}" placeholder="数字" step="any">`;
        return `<div class="k">${esc(p.name)}</div><div class="v">${ed}</div>`;
      }).join('') + '</div></div>';
    },
    relPropsHTML(s) {
      return Props.list.filter((p) => p.type === 'relation').map((p) => {
        const v = (s.props || {})[String(p.id)] || [];
        return `<div class="sec"><div class="st"><h3>${esc(p.name)}</h3><span class="n">${v.length}</span></div><div class="list">${v.map((x) => `<div class="it" data-act="jump" data-id="${x.id}"><span class="m">${esc(x.name)}</span><span class="x" data-act="detail" data-id="${x.id}">ⓘ</span><span class="x" data-act="prel-rm" data-pid="${p.id}" data-id="${x.id}">✕</span></div>`).join('') || '<div class="muted" style="font-size:12px">还没有</div>'}</div>
          <input type="text" class="wide" data-pin="rel" data-pid="${p.id}" placeholder="搜索歌名或歌手，添加到「${esc(p.name)}」"><div class="list prelres" data-pid="${p.id}"></div></div>`;
      }).join('');
    },
    async loadSuggestions() {
      const box = Drawer.el().querySelector('.sugg');
      if (!box || !Drawer.song) return;
      let list = [];
      try { list = await rpc('suggestions', { id: Drawer.song.id, limit: 8 }); } catch (e) { box.innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
      const relProps = Props.list.filter((p) => p.type === 'relation');
      if (!relProps.some((p) => 'prop:' + p.id === Drawer.suggTarget)) Drawer.suggTarget = relProps.length ? 'prop:' + relProps[0].id : null;
      const picker = relProps.length > 1 ? `<div style="text-align:right;margin:-2px 0 4px"><select data-pin="sugg-target" title="＋ 加入到">${relProps.map((p) => ['prop:' + p.id, p.name]).map(([k, l]) => `<option value="${k}" ${Drawer.suggTarget === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>`
        : '';
      const tgtName = (relProps.find((p) => 'prop:' + p.id === Drawer.suggTarget) || {}).name || '';
      box.innerHTML = list.length ? picker + list.map((x) => `<div class="it sg" data-act="jump" data-id="${x.id}">
          ${x.cover ? Covers.html(x.cover, Covers.S, 'cvs') : '<span class="ph"></span>'}
          <span class="m">${esc(x.name)} <span class="muted" style="font-size:11px">${esc(x.artists || '')}</span><span class="a">
            ${x.kinds.map((k) => `<span class="kb" title="${esc(k.info || '')}"><i style="background:${edgeStyle(k.kind).color}"></i>${edgeStyle(k.kind).label}${k.kind === 'feel' && k.score != null ? ` <b>${Math.round(k.score * 100)}%</b>` : k.kind === 'similar' && k.score != null ? ` <b>第${Math.round((1 - k.score) * 25) + 1}位</b>` : ''}</span>`).join('')}</span></span>
          ${Drawer.suggTarget ? `<span class="x add" data-act="sugg-add" data-id="${x.id}" title="加入「${esc(tgtName)}」">＋</span>` : ''}<span class="x" data-act="sugg-dismiss" data-id="${x.id}" title="不再推荐">✕</span></div>`).join('')
        : '<div class="muted" style="font-size:12px">暂无</div>';
    },

    editHTML(s) {
      const v = (x) => esc(x == null ? '' : x);
      return `<div class="props" style="align-items:center">
        <div class="k">发行日期</div><div class="v"><input type="text" data-dp data-ed="release" placeholder="选择日期" value="${fmtDay(s.release)}"></div>
        <div class="k">语种</div><div class="v"><input type="text" data-ed="language" value="${v((s.language_list || []).join(' / '))}" placeholder="多个用 / 分隔，如 日语 / 英语"></div>
        <div class="k">BPM</div><div class="v"><input type="number" data-ed="bpm" value="${v(s.bpm)}"></div>
        <div class="k">曲风</div><div class="v"><input type="text" data-ed="genres" value="${v((s.genre_list || []).join(' / '))}" placeholder="多个用 / 分隔"></div>
        <div class="k"></div><div class="v" style="display:flex;gap:6px;align-items:center;margin-top:4px">
          <button class="btn primary" data-act="save-fields">保存</button><button class="btn" data-act="cancel-fields">取消</button></div>
        <div class="k"></div><div class="v hint">清空后保存即恢复自动数据；手动修改的值不会被同步覆盖。</div>
      </div>`;
    },
    async saveFields() {
      const el = Drawer.el(), s = Drawer.song, f = {};
      const val = (k) => el.querySelector(`[data-ed=${k}]`).value.trim();
      const same = (a, b) => String(a == null ? '' : a) === String(b == null ? '' : b);
      if (!same(val('release'), fmtDay(s.release))) f.release = val('release') || null;
      if (!same(val('bpm'), s.bpm)) f.bpm = val('bpm') || null;
      if (!same(val('language'), (s.language_list || []).join(' / '))) f.language = val('language') || null;
      if (!same(val('genres'), (s.genre_list || []).join(' / '))) f.genres = val('genres') || null;
      Drawer.editing = false;
      if (Object.keys(f).length) {
        await rpc('set_fields', { song: Drawer.ref, fields: f });
        if (f.language === null || f.genres === null || f.bpm === null) Sync.runWiki();
        if (f.artists === null) Sync.refreshDetails([String(s.id)]);   // back to NetEase's artists
        if ('artists' in f) { meta.delete(String(s.id)); Cols.refresh([String(s.id)]); }
        toast('已保存');
      }
      await Drawer.reload();
    },

    async onClick(e) {
      const t = e.target.closest('[data-act]');
      if (!t || !Drawer.el().contains(t)) return false;
      const act = t.dataset.act, s = Drawer.song;
      try {
        if (act === 'close') Drawer.close();
        else if (act === 'sugg-add') {
          e.stopPropagation();
          const tgt = Drawer.suggTarget;
          if (!tgt) return;
          await rpc('add_prop_link', { prop_id: tgt.slice(5), a: s.id, b: t.dataset.id, song: Drawer.ref });
          toast('已加为关联'); await Drawer.reload(); Cols.refresh([t.dataset.id]);
        } else if (act === 'sugg-dismiss') {
          e.stopPropagation(); await rpc('dismiss', { a: s.id, b: t.dataset.id }); await Drawer.loadSuggestions();
        } else if (act === 'ptag-add') {
          const cur = ((s.props || {})[t.dataset.pid] || []).concat(t.dataset.v);
          const typed = Drawer.el().querySelector(`[data-pin=tags][data-pid="${t.dataset.pid}"]`); if (typed) typed.value = '';
          await rpc('set_prop', { song: Drawer.ref, prop_id: t.dataset.pid, value: cur }); await Drawer.reload();
          const inp = Drawer.el().querySelector(`[data-pin=tags][data-pid="${t.dataset.pid}"]`); if (inp) inp.focus();   // keep picking
        } else if (act === 'ptag-rm') {
          const cur = ((s.props || {})[t.dataset.pid] || []).filter((x) => x !== t.dataset.v);
          await rpc('set_prop', { song: Drawer.ref, prop_id: t.dataset.pid, value: cur }); await Drawer.reload();
        } else if (act === 'prel-rm') {
          e.stopPropagation(); await rpc('remove_prop_link', { prop_id: t.dataset.pid, a: s.id, b: t.dataset.id }); await Drawer.reload(); Cols.refresh([t.dataset.id]);
        } else if (act === 'add-note') { Drawer.addNoteBox(); }
        else if (act === 'save-note') { await Drawer.saveNote(t.closest('.nt').querySelector('textarea')); }
        else if (act === 'prel-add') {
          await rpc('add_prop_link', { prop_id: t.dataset.pid, a: s.id, b: t.dataset.id, song: Drawer.ref }); await Drawer.reload(); Cols.refresh([t.dataset.id]);
        }
        else if (act === 'art-rm') Drawer.setArtists('rm', [t.dataset.v]);
        else if (act === 'art-add') { const i = Drawer.el().querySelector('[data-pin=art]'); if (i) i.value = ''; Drawer.setArtists('add', [t.dataset.v]); }
        else if (act === 'edit-fields') { Drawer.editing = true; Drawer.render(); const i = Drawer.el().querySelector('[data-ed=release]'); if (i) i.focus(); }
        else if (act === 'cancel-fields') { Drawer.editing = false; Drawer.render(); }
        else if (act === 'save-fields') await Drawer.saveFields();
        else if (act === 'rate') { const v = Number(t.dataset.v); await rpc('set_rating', { song: Drawer.ref, rating: s.rating === v ? 0 : v }); await Drawer.reload(); }
        else if (act === 'untag') { await rpc('remove_tag', { song_id: s.id, tag_id: t.dataset.id }); await Drawer.reload(); }
        else if (act === 'unrel') { e.stopPropagation(); await rpc('remove_relation', { a: s.id, b: t.dataset.id }); await Drawer.reload(); Cols.refresh([t.dataset.id]); }
        else if (act === 'detail') { e.stopPropagation(); await Drawer.open(t.dataset.id, null); }
        else if (act === 'rel') { await rpc('add_relation', { a: s.id, b: t.dataset.id, song: Drawer.ref }); Drawer.relQ = ''; await Drawer.reload(); Cols.refresh([t.dataset.id]); }
        else if (act === 'jump') await jump(t.dataset.id);
        else if (act === 'play') { if (Graph.el()) Graph.close(); await play(s.id); }
        else if (act === 'locate') { if (Graph.el()) Graph.close(); await jump(s.id); }
        else if (act === 'graph') { await Graph.open(s.id); }
        else if (act === 'jump-in') await jump(s.id, t.dataset.pl);
        else if (act === 'filter') {
          const pl = NCM.currentPlaylist();
          if (!pl) { toast('请先打开一个歌单'); return true; }
          const f = t.dataset.f, v = t.dataset.v;
          if (f === 'year' || f === 'first_listen') await Filter.addCond(pl.id, { field: f, op: 'between', values: [`${v}-01-01`, `${v}-12-31`], labels: [String(v)] });
          else if (f === 'bpm') await Filter.addCond(pl.id, { field: 'bpm', op: 'between', values: [Number(v) - 5, Number(v) + 5], labels: [`${Number(v) - 5}–${Number(v) + 5}`] });
          else if (f === 'play_count' || f === 'comment_count') await Filter.addCond(pl.id, { field: f, op: 'between', values: [Number(v), null], labels: [`≥ ${f === 'comment_count' ? fmtCount(Number(v)) : v}`] });
          else await Filter.addCond(pl.id, { field: f, values: [v], labels: [t.dataset.l || v] });
        }
      } catch (err) { toast(err.message); }
      return true;
    },
    _t: null,
    onKey(e) {
      const k = e.target.dataset && e.target.dataset.in;
      if (e.key === 'Escape' && Drawer.el().classList.contains('open')) { Drawer.close(); return true; }
      if (e.key === 'Escape' && Graph.el() && Graph.el().classList.contains('open')) {
        if (Graph.only || Graph.relMode === 'two') { Graph.relMode = 'direct'; Graph.setOnly(null); return true; }
        if (Graph.sel) { Graph.select(null); return true; }
        Graph.close(); return true;
      }
      if (k === 'newtag' && e.key === 'Enter' && !e.isComposing) {
        const name = e.target.value.trim();
        if (!name) return true;
        e.target.value = '';
        rpc('add_tag', { song: Drawer.ref, name }).then(async () => {
          await Drawer.reload();
          const i = Drawer.el().querySelector('[data-in=newtag]'); if (i) i.focus();
        }, (er) => toast(er.message));
        return true;
      }
      if (k === 'note' && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { Drawer.saveNote(e.target); return true; }
      const pin = e.target.dataset && e.target.dataset.pin;
      if (pin === 'tags' && e.key === 'Enter' && !e.isComposing) {
        const v = e.target.value.trim(); if (!v) return true;
        const pid = e.target.dataset.pid;
        e.target.value = '';   // taken: the box starts empty again
        const cur = ((Drawer.song.props || {})[pid] || []).concat(v.split(/[\/、,，]/).map((x) => x.trim()).filter(Boolean));
        rpc('set_prop', { song: Drawer.ref, prop_id: pid, value: cur }).then(async () => { await Drawer.reload(); const i = Drawer.el().querySelector(`[data-pin=tags][data-pid="${pid}"]`); if (i) i.focus(); }, (er) => toast(er.message));
        return true;
      }
      if (pin === 'art' && e.key === 'Enter' && !e.isComposing) {
        const v = e.target.value.trim(); if (!v) return true;
        e.target.value = '';
        Drawer.setArtists('add', v.split(/[\/、,，]/).map((x) => x.trim()).filter(Boolean));
        return true;
      }
      if (pin === 'num' && e.key === 'Enter') { e.target.blur(); return true; }
      if (pin === 'rel') {
        clearTimeout(Drawer._t2);
        const el = e.target, pid = el.dataset.pid;
        Drawer._t2 = setTimeout(async () => {
          const q = el.value.trim();
          const res = q ? await rpc('search_songs', { q, limit: 10, exclude: Drawer.song.id }) : [];
          const box = Drawer.el().querySelector(`.prelres[data-pid="${pid}"]`);
          if (box) box.innerHTML = res.map((x) => `<div class="it" data-act="prel-add" data-pid="${pid}" data-id="${x.id}"><span class="m">＋ ${esc(x.name)} <span class="muted">${esc(x.artists || '')}</span></span></div>`).join('') || (q ? '<div class="muted">没有找到</div>' : '');
        }, 220);
      }
      if (e.target.dataset && e.target.dataset.ed && e.key === 'Enter' && !e.isComposing) { Drawer.saveFields().catch((er) => toast(er.message)); return true; }
      if (k === 'relq') {
        clearTimeout(Drawer._t);
        Drawer._t = setTimeout(async () => {
          const el = Drawer.el().querySelector('[data-in=relq]');
          if (!el) return;
          Drawer.relQ = el.value;
          const res = Drawer.relQ.trim() ? await rpc('search_songs', { q: Drawer.relQ, limit: 12, exclude: Drawer.song.id }) : [];
          const box = Drawer.el().querySelector('.relres');
          box.innerHTML = res.map((x) => `<div class="it" data-act="rel" data-id="${x.id}"><span class="m">＋ ${esc(x.name)} <span class="muted">${esc(x.artists || '')}</span></span></div>`).join('') || (Drawer.relQ.trim() ? '<div class="muted">没有找到</div>' : '');
        }, 220);
      }
      return false;
    },
    onBlur(e) {
      if (e.target.dataset && e.target.dataset.in === 'note') Drawer.saveNote(e.target);
      if (e.target.dataset && e.target.dataset.pin === 'num') {
        const pid = e.target.dataset.pid, v = e.target.value.trim();
        const old = (Drawer.song.props || {})[pid];
        if (String(old ?? '') !== v) rpc('set_prop', { song: Drawer.ref, prop_id: pid, value: v === '' ? null : v }).then(() => Drawer.reload(), (er) => toast(er.message));
      }
    },
    // 歌手 edited one name at a time: add or take away a name, the others stay
    async setArtists(how, names) {
      const s = Drawer.song;
      const cur = (s.artist_list && s.artist_list.length ? s.artist_list : (s.artists || '').split(' / ').filter(Boolean));
      const next = how === 'add' ? [...cur, ...names.filter((n) => !cur.includes(n))] : cur.filter((n) => !names.includes(n));
      try {
        await rpc('set_fields', { song: Drawer.ref, fields: { artists: next.length ? next.join(' / ') : null } });
        if (!next.length) Sync.refreshDetails([String(s.id)]);   // nothing left: back to NetEase's artists
        meta.delete(String(s.id)); Cols.refresh([String(s.id)]);
        await Drawer.reload();
        if (how === 'add') { const i = Drawer.el().querySelector('[data-pin=art]'); if (i) i.focus(); }
      } catch (er) { toast(er.message); }
    },
    // notes: one or more, each stamped with when it was written (and last changed)
    noteTime(n) {
      if (!n.created_at) return '';
      const t = (sec) => { const d = new Date(sec * 1000); return `${fmtDay(d.getTime())} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
      return t(n.created_at) + (n.updated_at && n.updated_at - n.created_at > 60 ? ` · 改于 ${t(n.updated_at)}` : '');
    },
    TICK: '<svg width="12" height="12" viewBox="0 0 12 12"><path d="M2.5 6.4 5 8.8 9.5 3.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    // dirty: text not saved yet · done: just saved
    noteState(el, state) {
      const nt = el.closest('.nt'); if (!nt) return;
      clearTimeout(nt._t);
      nt.classList.toggle('dirty', state === 'dirty'); nt.classList.toggle('done', state === 'done');
      if (state) nt.querySelector('.nsave span').textContent = state === 'done' ? '已保存' : '保存';
      if (state === 'done') nt._t = setTimeout(() => nt.classList.remove('done'), 1800);
    },
    noteChanged(el) {
      const old = ((Drawer.song && Drawer.song.notes) || []).find((n) => String(n.id) === el.dataset.nid);
      return (el.value || '').trim() !== (old ? old.text : '');
    },
    noteBox(n) {
      return `<div class="nt">${n && n.created_at ? `<div class="ntime">${Drawer.noteTime(n)}</div>` : ''}
        <textarea class="note" data-in="note" data-nid="${n ? n.id : 'new'}" placeholder="听感、场景、记忆……">${esc(n ? n.text : '')}</textarea>
        <div class="nfoot"><button class="nsave" data-act="save-note" title="⌘↩ 也可以保存">${Drawer.TICK}<span>保存</span></button></div></div>`;
    },
    notesHTML(s) {
      const notes = s.notes || [];
      if (!notes.length) return Drawer.noteBox(null);
      return notes.map((n) => Drawer.noteBox(n)).join('') + `<button class="addnote" data-act="add-note">＋ 再写一段</button>`;
    },
    async saveNote(el) {
      if (!Drawer.song) return;
      if (el._busy) { el._again = true; return; }   // one save at a time per box (blur and ⌘↩ can both fire)
      el._busy = true;
      try { await Drawer._saveNote(el); } finally { el._busy = false; }
      if (el._again) { el._again = false; await Drawer.saveNote(el); }
    },
    async _saveNote(el) {
      const nid = el.dataset.nid, v = (el.value || '').trim();
      const notes = Drawer.song.notes || (Drawer.song.notes = []);
      const old = notes.find((n) => String(n.id) === nid);
      if (nid === 'new' ? !v : v === (old ? old.text : '')) return;
      try {
        if (nid === 'new') {
          const n = await rpc('add_note', { song: Drawer.ref, text: v });
          if (!n) return;
          notes.push(n); el.dataset.nid = String(n.id);
          el.insertAdjacentHTML('beforebegin', `<div class="ntime">${Drawer.noteTime(n)}</div>`);
          const box = el.closest('.sec'); if (box && !box.querySelector('.addnote')) box.insertAdjacentHTML('beforeend', `<button class="addnote" data-act="add-note">＋ 再写一段</button>`);
        } else {
          Drawer.song.notes = (await rpc('edit_note', { id: nid, text: v })) || [];
          const n = Drawer.song.notes.find((x) => String(x.id) === nid);
          const tm = el.parentElement.querySelector('.ntime');
          if (!n) { if (document.activeElement !== el) el.parentElement.remove(); }   // emptied: that note is gone
          else if (tm) tm.textContent = Drawer.noteTime(n);
        }
        Drawer.song.note = (Drawer.song.notes || []).map((n) => n.text).join('\n\n');
        Drawer.noteState(el, (el.value || '').trim() === v ? 'done' : 'dirty');   // typed on while saving: still something to save
        Cols.refresh([Drawer.song.id]);
      } catch (err) { toast(err.message); }
    },
    addNoteBox() {
      const btn = Drawer.el().querySelector('.addnote');
      if (!btn) return;
      const empty = Drawer.el().querySelector('[data-in=note][data-nid=new]');
      if (empty) { empty.focus(); return; }
      btn.insertAdjacentHTML('beforebegin', Drawer.noteBox(null));
      const t = Drawer.el().querySelector('[data-in=note][data-nid=new]'); if (t) t.focus();
    },
  };
  api.Drawer = Drawer;


  // ================================================================ song graph v2
  const GRAPH_CSS = `
    .ui.under .graph, .ui.under .drawer, .ui.under .pop, .ui.under .totop, .ui.under .hbar, .ui.under .toast { z-index: 990 !important; }
    .graph { position: fixed; top: 0; left: 0; right: 0; bottom: 0; z-index: 2147483050; background: var(--mn-page); display: none; color: rgb(var(--mn-ink)); overflow: hidden;
      font-family: -apple-system, "PingFang SC", "Helvetica Neue", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Yu Gothic UI", sans-serif; }
    .graph.open { display: block; }
    .graph .gbg { position: absolute; inset: -80px; background-size: cover; background-position: center; filter: blur(70px) saturate(1.35);
      opacity: 0; transition: opacity .6s ease; pointer-events: none; }
    .graph .gbg.on { opacity: 1; }
    .graph .gdim { position: absolute; inset: 0; background: rgba(12,14,20,.5); opacity: 0; transition: opacity .6s ease; pointer-events: none; }
    .graph.dark .gdim { opacity: 1; }
    .graph canvas { position: absolute; inset: 0; width: 100%; height: 100%; cursor: grab; }
    .graph canvas.gtw { pointer-events: none; }
    .graph canvas.drag { cursor: grabbing; } .graph canvas.hover { cursor: pointer; }
    .graph .gbar { transition: right .3s cubic-bezier(.22,.8,.24,1); position: absolute; top: 14px; left: 20px; right: 20px; display: flex; gap: 12px; align-items: center; pointer-events: none; z-index: 3; }
    .graph .gbar > * { pointer-events: auto; }
    .graph .gtitle { font-size: 18px; font-weight: 700; letter-spacing: .5px; margin-right: 4px; }
    .graph .gsp { flex: 1; pointer-events: none !important; }
    .graph .gseg { display: inline-flex; background: rgba(var(--mn-ink),.06); border-radius: 16px; padding: 2px; }
    .graph .gseg button { height: 26px; padding: 0 13px; border: none; background: transparent; border-radius: 13px; font-size: 13px; color: rgba(var(--mn-ink),.6); cursor: pointer; }
    .graph .gseg button.on { background: var(--mn-surface); color: rgb(var(--mn-ink)); font-weight: 600; box-shadow: 0 1px 3px rgba(var(--mn-ink),.12); }
    .graph .gchips { display: flex; gap: 6px; flex-wrap: wrap; }
    .graph .gchip { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px; border-radius: 14px; font-size: 12px; cursor: pointer;
      background: rgba(var(--mn-ink),.06); color: rgb(var(--mn-ink)); user-select: none; transition: opacity .15s; }
    .graph .gchip i { width: 14px; height: 0; border-top: 2px solid; display: inline-block; }
    .graph .gchip .n { color: rgba(var(--mn-ink),.45); font-size: 11px; }
    .graph .gchip.off { opacity: .42; }
    .graph .gchip:hover { background: rgba(var(--mn-ink),.1); }
    .graph .gsearch { position: relative; }
    .graph .gsearch input { width: 200px; height: 32px; background: rgba(var(--mn-ink),.06); border: none; border-radius: 16px; padding: 0 14px; font-size: 13px; color: inherit; }
    .graph .gsearch input:focus { background: var(--mn-surface); box-shadow: 0 0 0 1px rgba(var(--mn-ink),.12); outline: none; }
    .graph .gres { position: absolute; top: 38px; right: 0; width: 300px; background: var(--mn-surface); border-radius: 12px; padding: 4px; display: none; color: rgb(var(--mn-ink));
      box-shadow: 0 8px 28px rgba(15,15,15,.16); max-height: 360px; overflow: auto; }
    .graph .gres .r { display: flex; align-items: center; gap: 10px; padding: 6px 8px; border-radius: 8px; cursor: pointer; font-size: 13px; }
    .graph .gres .r:hover, .graph .gres .r.sel { background: rgba(var(--mn-ink),.06); }
    .graph .gres img, .graph .gres .ph { width: 32px; height: 32px; border-radius: 6px; object-fit: cover; background: rgba(var(--mn-ink),.06); flex: none; }
    .graph .gres .t { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .graph .icb { width: 32px; height: 32px; border-radius: 16px; border: none; background: rgba(var(--mn-ink),.06); cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; font-size: 15px; color: rgba(var(--mn-ink),.75); }
    .graph .icb:hover { background: rgba(var(--mn-ink),.12); color: rgb(var(--mn-ink)); }
    .graph .gzoom { transition: right .3s cubic-bezier(.22,.8,.24,1); position: absolute; right: 20px; bottom: calc(20px + var(--mn-player, 0px)); display: flex; flex-direction: column; gap: 6px; z-index: 3;
      transition: right .28s cubic-bezier(.22,.8,.24,1), bottom .28s cubic-bezier(.22,.8,.24,1); will-change: right; }
    .graph .gzoom .icb { background: var(--mn-glass); box-shadow: 0 1px 4px rgba(var(--mn-ink),.12); }
    .graph .gpanel { position: absolute; left: 20px; bottom: calc(20px + var(--mn-player, 0px)); z-index: 3; font-size: 12px; max-width: 300px; }
    .graph .gpanel:empty { display: none; }
    .graph .gstat { position: absolute; left: 22px; bottom: calc(18px + var(--mn-player, 0px)); font-size: 12px; color: rgba(var(--mn-ink),.45); pointer-events: none; z-index: 2; }
    .graph.hassel .gstat { display: none; }
    .graph .gdd { height: 32px; padding: 0 12px; border: none; border-radius: 16px; background: rgba(var(--mn-ink),.06); color: inherit; font-size: 13px; cursor: pointer;
      display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
    .graph .gdd:hover { background: rgba(var(--mn-ink),.11); }
    .graph .gdd .l { color: rgba(var(--mn-ink),.5); }
    .graph .gdd .dots { display: inline-flex; gap: 2px; } .graph .gdd .dots i { width: 7px; height: 7px; border-radius: 4px; display: inline-block; }
    .graph .gdd svg { opacity: .55; }
    .graph .gddm { position: absolute; z-index: 7; min-width: 168px; color: rgb(var(--mn-ink)); border-radius: 14px; padding: 5px; font-size: 13px;
      background: var(--mn-glass); backdrop-filter: blur(28px) saturate(1.6); -webkit-backdrop-filter: blur(28px) saturate(1.6);
      box-shadow: 0 0 0 .5px rgba(15,15,15,.08), 0 12px 36px rgba(15,15,15,.16); }
    .graph .gddm .hd { font-size: 11px; color: rgba(var(--mn-ink),.45); padding: 8px 8px 6px; }
    .graph .gddm .gseg { margin: 0 6px 4px; background: rgba(var(--mn-ink),.06); }
    .graph .gddm .gseg button { color: rgba(var(--mn-ink),.6); } .graph .gddm .gseg button.on { background: var(--mn-surface); color: rgb(var(--mn-ink)); }
    .graph .gddm .it { display: flex; align-items: center; gap: 10px; height: 34px; padding: 0 10px; border-radius: 9px; cursor: pointer; white-space: nowrap; }
    .graph .gddm .it:hover { background: rgba(var(--mn-ink),.06); }
    .graph .gddm .it .t { flex: 1; } .graph .gddm .it .sub { display: none; }
    .graph .gddm .it.two { height: auto; min-height: 34px; padding-top: 6px; padding-bottom: 6px; }
    .graph .gddm .it .t small { display: block; font-size: 11px; line-height: 15px; color: rgba(var(--mn-ink),.5); max-width: 190px; overflow: hidden; text-overflow: ellipsis; }
    .graph .gddm .it .n { font-size: 11px; color: rgba(var(--mn-ink),.4); font-variant-numeric: tabular-nums; }
    /* a check mark on the right, like a native menu */
    .graph .gddm .rd, .graph .gddm .cb { order: 10; width: 14px; height: 14px; flex: none; position: relative; margin-left: 4px; }
    .graph .gddm .it.on .rd::after, .graph .gddm .cb.on::after { content: ''; position: absolute; left: 4px; top: 0; width: 4px; height: 9px;
      border: solid #fc3d49; border-width: 0 2px 2px 0; transform: rotate(45deg); }
    .graph .gddm .it.ck:not(:has(.cb.on)) .t, .graph .gddm .it.ck:not(:has(.cb.on)) .ln { opacity: .45; }
    .graph .gddm .ln { width: 16px; height: 0; border-top: 2px solid; display: inline-block; flex: none; }
    .graph .gddm .sl { display: flex; align-items: center; gap: 10px; padding: 2px 12px 10px 36px; font-size: 12px; color: rgba(var(--mn-ink),.55); white-space: nowrap; }
    .graph .gddm .sl b { color: rgb(var(--mn-ink)); font-weight: 600; min-width: 30px; text-align: right; font-variant-numeric: tabular-nums; }
    .graph .gddm .sl input { -webkit-appearance: none; appearance: none; flex: 1; min-width: 90px; height: 4px; margin: 0; border-radius: 2px; cursor: pointer;
      background: linear-gradient(to right, #fc3d49 var(--p, 50%), rgba(var(--mn-ink),.14) var(--p, 50%)); }
    .graph .gddm .sl input::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%; background: #fff;
      box-shadow: 0 0 0 .5px rgba(15,15,15,.12), 0 1px 4px rgba(15,15,15,.25); }
    .graph button:focus, .graph button:focus-visible, .graph input:focus-visible { outline: none; }
    .graph .gseg.wide2 { display: flex; } .graph .gseg.wide2 button { flex: 1; }
    .graph .gpa.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .graph .gpa.grid .pbtn { width: 100%; }
    .graph .gpa.gfoot { margin: 6px 0 0; padding: 10px 6px 2px; border-top: 1px solid rgba(var(--mn-ink),.08); flex: none; }
    .graph.dark .gpa.gfoot { border-top-color: rgba(255,255,255,.12); }
    .graph .gfilters { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; max-width: 40vw; }
    .graph .gfc { display: inline-flex; align-items: center; gap: 4px; height: 32px; padding: 0 6px 0 12px; border-radius: 16px; background: rgba(252,61,73,.1); color: var(--mn-accent-ink); font-size: 12px; cursor: pointer; white-space: nowrap; max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
    .graph .gfc b { font-weight: 600; } .graph .gfc .x { padding: 0 6px; opacity: .55; } .graph .gfc .x:hover { opacity: 1; }
    .graph .gfm { height: 32px; display: inline-flex; align-items: center; padding: 0 12px; border-radius: 16px; font-size: 12px; cursor: pointer; background: rgba(var(--mn-ink),.06); white-space: nowrap; }
    .graph.dark .gfm { background: rgba(255,255,255,.14); }
    .graph .gdd.gfon { background: rgba(252,61,73,.12); color: var(--mn-accent-ink); }
    .graph.dark .gdd.gfon { background: rgba(255,255,255,.24); color: #fff; }
    .graph .gddm .glg { border-top: 1px solid rgba(var(--mn-ink),.08); margin: 4px 6px 0; padding: 8px 4px 4px; font-size: 12px; display: grid; gap: 5px; max-height: 240px; overflow: auto; }
    .graph.dark .gddm .glg { border-top-color: rgba(255,255,255,.12); }
    .graph .gddm .glg > div { display: flex; align-items: center; gap: 8px; } .graph .gddm .glg span:nth-child(2) { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .graph .gddm .glg i { width: 9px; height: 9px; border-radius: 50%; flex: none; } .graph .gddm .glg .lt { opacity: .5; font-variant-numeric: tabular-nums; }
    .graph .gph { display: flex; align-items: center; gap: 6px; } .graph .gph .gseg { flex: 1; }
    .graph .gfold, .graph .gunfold { border: none; background: rgba(var(--mn-ink),.06); color: inherit; cursor: pointer; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; }
    .graph .gfold { width: 26px; height: 26px; flex: none; } .graph .gfold:hover, .graph .gunfold:hover { background: rgba(var(--mn-ink),.12); }
    .graph .gpanel.folded { top: 92px; bottom: auto; }
    .graph .gunfold { height: 32px; padding: 0 10px 0 12px; gap: 6px; font-size: 12px; background: var(--mn-glass); backdrop-filter: blur(20px); box-shadow: 0 2px 10px rgba(15,15,15,.1); }
    .graph.dark .gfold, .graph.dark .gunfold { background: rgba(255,255,255,.14); }
    .graph .gbar > * { flex: none; } .graph .gbar .gsp { flex: 1; } .graph .gtitle, .graph .gseg button { white-space: nowrap; }
    .graph .gdiv { width: 1px; height: 18px; background: rgba(var(--mn-ink),.12); }
    /* narrow window: drop the little labels in the top bar, shorter search box */
    .graph.narrow .gbar { gap: 8px; }
    .graph.narrow .gsearch input { width: 140px; }
    .graph.narrow .gpanel.rel { width: 300px; max-width: 300px; }
    /* narrower still: the song card keeps only 播放 (and ✕); no 定位 / 详情 */
    .graph.compact .gcard [data-gact=locate], .graph.compact .gcard [data-gact=detail], .graph.compact .gcard .rel,
    .graph .gcard.cardmin [data-gact=locate], .graph .gcard.cardmin [data-gact=detail], .graph .gcard.cardmin .rel, .graph .gcard.nodetail [data-gact=detail] { display: none; }
    .graph.compact .gcard, .graph .gcard.cardmin { gap: 10px; padding-right: 10px; }
    .graph.compact .gcard .info, .graph .gcard.cardmin .info { min-width: 80px; max-width: 170px; }
    .graph.compact .gcard img, .graph.compact .gcard .ph, .graph .gcard.cardmin img, .graph .gcard.cardmin .ph { width: 44px; height: 44px; }
    .graph.tight [data-gdd=show] .l, .graph.tight [data-gact=iso-toggle] .l { display: none; }
    .graph.tight .gsearch input { width: 110px; }
    .graph.tighter .gsearch { display: none; }
    .graph.compact .gpanel.rel { width: 260px; max-width: 260px; }
    .graph.compact .gsearch input { width: 110px; }
    .graph.compact .gseg button { padding: 0 9px; }
    .graph.dark .gfc { background: rgba(252,61,73,.35); color: #fff; } .graph.dark .gdiv { background: rgba(255,255,255,.2); }
    .graph .gi .k.via { color: rgba(var(--mn-ink),.45); } .graph .gi .k.via::before { display: none; }
    .graph.dark .gddm { color: #fff; background: rgba(36,38,46,.62); box-shadow: 0 0 0 .5px rgba(255,255,255,.12), 0 12px 36px rgba(0,0,0,.3); }
    .graph.dark .gddm .it:hover { background: rgba(255,255,255,.08); }
    .graph.dark .gddm .it .n, .graph.dark .gddm .sl { color: rgba(255,255,255,.55); } .graph.dark .gddm .sl b { color: #fff; }
    .graph.dark .gddm .sl input { background: linear-gradient(to right, #fc3d49 var(--p, 50%), rgba(255,255,255,.2) var(--p, 50%)); }
    .graph.dark .gddm .gseg { background: rgba(255,255,255,.1); }
    .graph.dark .gddm .gseg button { color: rgba(255,255,255,.65); }
    .graph.dark .gddm .gseg button.on { background: rgba(255,255,255,.22); color: #fff; }
    .graph .gseg.small button { height: 26px; padding: 0 10px; font-size: 12px; }
    .graph.dark .gdd { background: rgba(255,255,255,.14); } .graph.dark .gdd:hover { background: rgba(255,255,255,.24); } .graph.dark .gdd .l { color: rgba(255,255,255,.65); }
    .graph.dark .gstat { color: rgba(255,255,255,.6); }
    .graph.dark .gi .k.via { color: rgba(255,255,255,.55); }
    .graph .gpanel .gseg button { height: 24px; padding: 0 10px; font-size: 12px; }
    .graph .gpanel .lbl { color: rgba(var(--mn-ink),.5); margin: 8px 0 4px; }
    .graph .glegend { line-height: 1.85; color: rgba(var(--mn-ink),.75); margin-top: 6px; }
    .graph .glegend i { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: 0; }
    .graph .glegend .grad { display: inline-block; width: 110px; height: 6px; border-radius: 3px; vertical-align: middle; margin: 0 6px; }
    .graph .glegend .lt, .graph .gstat { color: rgba(var(--mn-ink),.45); }
    .graph .gstat { margin-top: 6px; }
    .graph .gempty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: rgba(var(--mn-ink),.45); font-size: 14px; text-align: center; line-height: 1.9; pointer-events: none; }
    .graph .gsel { position: absolute; top: 60px; left: 50%; transform: translateX(-50%); font-size: 12px; background: rgb(var(--mn-ink)); color: var(--mn-surface); padding: 5px 12px; border-radius: 14px; display: none; z-index: 3; }
    .graph .gtip { position: absolute; display: none; max-width: 300px; font-size: 12px; background: rgba(var(--mn-ink),.92); color: var(--mn-surface); padding: 6px 10px; border-radius: 8px; pointer-events: none; z-index: 4; line-height: 1.5; }
    .graph .gtip .k { display: inline-block; width: 10px; height: 3px; border-radius: 2px; margin-right: 6px; vertical-align: middle; }
    .graph .gcard { transition: left .3s cubic-bezier(.22,.8,.24,1); position: absolute; left: 50%; bottom: calc(22px + var(--mn-player, 0px)); transform: translateX(-50%); display: none; align-items: center; gap: 14px; z-index: 3;
      background: var(--mn-glass); border-radius: 16px; padding: 10px 12px 10px 10px; box-shadow: 0 10px 34px rgba(15,15,15,.18); max-width: calc(100vw - 380px); }
    .graph .gcard img, .graph .gcard .ph { width: 56px; height: 56px; border-radius: 10px; object-fit: cover; flex: none; background: rgba(var(--mn-ink),.06); }
    .graph .gcard .info { min-width: 90px; max-width: 200px; }
    .graph .gcard .nm { font-weight: 600; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .graph .gcard .ar { font-size: 12px; color: rgba(var(--mn-ink),.55); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .graph .gcard .rel { font-size: 11px; color: rgba(var(--mn-ink),.55); margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .graph .gcard .rel span { margin-right: 8px; } .graph .gcard .rel i { display: inline-block; width: 10px; height: 3px; border-radius: 2px; margin-right: 4px; vertical-align: middle; }
    .graph .gcard .acts { display: flex; gap: 6px; flex: none; }
    .graph .gcard .acts .btn { height: 32px; padding: 0 13px; font-size: 13px; background: rgba(var(--mn-ink),.06); border-radius: 16px; border: none; cursor: pointer; color: inherit; }
    .graph .gcard .acts .btn:hover { background: rgba(var(--mn-ink),.12); }
    .graph .gcard .acts .btn.primary { background: #fc3d49; color: #fff; }
    .graph .gcard .acts .btn.primary:hover { background: #e8333f; }
    .graph .gcard .acts .btn.on { background: rgba(252,61,73,.12); color: var(--mn-accent-ink); }
    .graph .gpanel .lbl b { color: #283248; } .graph.dark .gpanel .lbl b { color: #fff; }
    .graph .gpanel input[type=range] { width: 220px; accent-color: #fc3d49; }
    .graph .gpanel.rel { width: 340px; max-width: 340px; top: 92px; bottom: calc(20px + var(--mn-player, 0px)); display: flex; flex-direction: column; background: var(--mn-glass);
      border-radius: 16px; box-shadow: 0 8px 28px rgba(15,15,15,.12); backdrop-filter: blur(20px); padding: 14px 8px 8px; }
    .graph .gph { padding: 0 8px 10px; font-size: 13px; }
    .graph .gpa { display: flex; gap: 6px; margin-top: 10px; }
    .graph .pbtn { height: 30px; padding: 0 14px; border: none; border-radius: 15px; background: rgba(var(--mn-ink),.07); color: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }
    .graph .pbtn:hover { background: rgba(var(--mn-ink),.13); }
    .graph .pbtn.primary { background: #fc3d49; color: #fff; } .graph .pbtn.primary:hover { background: #e8333f; }
    .graph .glist { overflow: auto; flex: 1; min-height: 0; }
    .graph .gi { display: flex; align-items: center; gap: 10px; padding: 6px 8px; border-radius: 10px; cursor: pointer; }
    .graph .gi:hover { background: rgba(var(--mn-ink),.06); }
    .graph .gi img, .graph .gi .ph { width: 36px; height: 36px; border-radius: 7px; object-fit: cover; flex: none; background: rgba(var(--mn-ink),.08); }
    .graph .gi .t { flex: 1; min-width: 0; }
    .graph .gi .nm { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .graph .gi .ar { font-size: 11px; color: rgba(var(--mn-ink),.5); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .graph .gi .ks { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; flex: none; }
    .graph .gi .k { font-size: 10px; color: rgba(var(--mn-ink),.6); white-space: nowrap; }
    .graph .gi .k::before { content: ''; display: inline-block; width: 8px; height: 3px; border-radius: 2px; background: var(--c); margin-right: 4px; vertical-align: middle; }
    .graph .gi .k b { color: #fc3d49; font-weight: 600; }
    .graph .gempty2 { font-size: 12px; color: rgba(var(--mn-ink),.5); padding: 8px; line-height: 1.7; }
    .graph .gmenu { position: absolute; z-index: 6; width: 280px; max-height: 360px; overflow: auto; background: var(--mn-surface); color: rgb(var(--mn-ink)); border-radius: 14px; padding: 8px;
      box-shadow: 0 10px 34px rgba(15,15,15,.2); font-size: 13px; }
    .graph .gmenu .new { display: flex; gap: 6px; padding: 2px 2px 8px; border-bottom: 1px solid rgba(var(--mn-ink),.08); }
    .graph .gmenu .new input { flex: 1; min-width: 0; height: 30px; border: none; background: rgba(var(--mn-ink),.06); border-radius: 15px; padding: 0 12px; font-size: 12px; color: inherit; }
    .graph .gmenu .sec { font-size: 11px; color: rgba(var(--mn-ink),.45); margin: 8px 6px 4px; }
    .graph .gmenu .it { display: flex; justify-content: space-between; gap: 8px; padding: 7px 8px; border-radius: 8px; cursor: pointer; }
    .graph .gmenu .it:hover { background: rgba(var(--mn-ink),.06); }
    .graph .gmenu .it .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .graph .gmenu .it .c { color: rgba(var(--mn-ink),.4); font-size: 11px; flex: none; }
    .graph.dark .gpanel.rel { background: rgba(255,255,255,.12); box-shadow: 0 10px 34px rgba(0,0,0,.25); }
    .graph.dark .gi:hover { background: rgba(255,255,255,.1); }
    .graph.dark .gi .ar, .graph.dark .gi .k, .graph.dark .gempty2 { color: rgba(255,255,255,.65); }
    .graph.dark .gi .k b { color: #fff; }
    .graph.dark .pbtn { background: rgba(255,255,255,.16); } .graph.dark .pbtn:hover { background: rgba(255,255,255,.26); }
    .graph.dark .pbtn.primary { background: #fc3d49; }
    /* immersive: blurred cover behind the selected song, like the lyrics page */
    .graph.dark { color: #fff; }
    .graph.dark .gseg { background: rgba(255,255,255,.14); }
    .graph.dark .gseg button { color: rgba(255,255,255,.7); }
    .graph.dark .gseg button.on { background: rgba(255,255,255,.9); color: #283248; box-shadow: none; }
    .graph.dark .gchip { background: rgba(255,255,255,.14); color: #fff; } .graph.dark .gchip .n { color: rgba(255,255,255,.6); }
    .graph.dark .gchip:hover, .graph.dark .icb:hover { background: rgba(255,255,255,.24); }
    .graph.dark .icb { background: rgba(255,255,255,.14); color: #fff; }
    .graph.dark .gzoom .icb { background: rgba(255,255,255,.18); box-shadow: none; }
    .graph.dark .gsearch input { background: rgba(255,255,255,.14); color: #fff; } .graph.dark .gsearch input::placeholder { color: rgba(255,255,255,.6); }
    .graph.dark .gsearch input:focus { background: rgba(255,255,255,.95); color: #283248; }
    .graph.dark .gpanel .lbl, .graph.dark .glegend .lt, .graph.dark .gstat { color: rgba(255,255,255,.6); }
    .graph.dark .glegend { color: rgba(255,255,255,.88); }
    .graph.dark .gcard { background: rgba(255,255,255,.14); color: #fff; box-shadow: 0 10px 34px rgba(0,0,0,.25); backdrop-filter: blur(20px); }
    .graph.dark .gcard .ar, .graph.dark .gcard .rel { color: rgba(255,255,255,.7); }
    .graph.dark .gcard .acts .btn { background: rgba(255,255,255,.16); } .graph.dark .gcard .acts .btn:hover { background: rgba(255,255,255,.26); }
    .graph.dark .gcard .acts .btn.primary { background: #fc3d49; }
    .graph.dark .gcard .acts .btn.on { background: rgba(255,255,255,.9); color: #283248; }
    /* ---- two skies. 白天: a pale sky with frosted-white glass; 夜晚 (and over a cover): deep night with clear glass.
       Every panel uses the same see-through glass as the toolbar buttons. */
    .graph { transition: transform .42s cubic-bezier(.32,.72,0,1); will-change: transform; }
    .graph.entering, .graph.leaving { transform: translateY(100%); }
    .graph.leaving { display: block; pointer-events: none; }
    .graph:not(.dark) { --mn-accent-ink: #e5323e; --mn-glass: rgba(255,255,255,.55); background: linear-gradient(170deg, #f6f8fd 0%, #eef2f9 55%, #e6ecf6 100%); }
    .graph.dark { --mn-ink: 255,255,255; --mn-surface: rgba(255,255,255,.14); --mn-glass: rgba(255,255,255,.12); color: #fff; }
    .graph.dark:not(.day) { background: radial-gradient(90% 70% at 75% 15%, rgba(52,70,150,.55) 0%, rgba(52,70,150,0) 60%), linear-gradient(170deg, #0d1d4a 0%, #0a1638 40%, #071029 70%, #040915 100%); }
    .graph.dark.day { background: #2a2f3d; }
    .graph .gdim { background: rgba(8,10,18,.55); }
    .graph .gbar { left: 54px; }
    .graph .glights { position: absolute; left: 10px; top: 10px; display: flex; gap: 8px; z-index: 5; }
    .graph .glights span { width: 12px; height: 12px; border-radius: 50%; cursor: pointer; box-shadow: inset 0 0 0 .5px rgba(0,0,0,.18); }
    .graph .glights span:nth-child(1) { background: #ff5f57; } .graph .glights span:nth-child(2) { background: #febc2e; } .graph .glights span:nth-child(3) { background: #28c840; }
    .graph .glights:hover span { filter: brightness(.92); }
    .graph .gclose { position: absolute; left: 14px; top: 14px; width: 32px; height: 32px; border-radius: 8px; border: none; background: none; color: inherit; opacity: .75;
      display: inline-flex; align-items: center; justify-content: center; cursor: pointer; z-index: 4; }
    .graph .gclose:hover { opacity: 1; background: none; }
    .graph .gclose svg * { transition: stroke-width .15s; } .graph .gclose:hover svg * { stroke-width: 2.6; }
    .graph .gsky { margin-left: -4px; }
    .graph .gdd, .graph .icb, .graph .gseg, .graph .gsearch input, .graph .pbtn:not(.primary), .graph .gcard .acts .btn:not(.primary), .graph .ghandle {
      backdrop-filter: blur(20px) saturate(1.3); -webkit-backdrop-filter: blur(20px) saturate(1.3); }
    .graph:not(.dark) .gdd, .graph:not(.dark) .icb, .graph:not(.dark) .gseg, .graph:not(.dark) .gsearch input { background: rgba(255,255,255,.55); box-shadow: 0 0 0 .5px rgba(40,50,72,.08); }
    .graph:not(.dark) .gdd:hover, .graph:not(.dark) .icb:hover { background: rgba(255,255,255,.8); }
    .graph .gsearch input:focus, .graph.dark .gsearch input:focus { background: rgba(var(--mn-ink),.16); color: inherit; box-shadow: 0 0 0 1px rgba(var(--mn-ink),.2); }
    .graph:not(.dark) .gsearch input:focus { background: rgba(255,255,255,.8); }
    /* menus, results, tooltips, the card and the side panel: the same glass as the buttons */
    .graph .gddm, .graph .gres, .graph .gmenu, .graph .gtip, .graph .gcard, .graph .gpanel.rel {
      backdrop-filter: blur(26px) saturate(1.4); -webkit-backdrop-filter: blur(26px) saturate(1.4); }
    .graph.dark .gddm, .graph.dark .gres, .graph.dark .gmenu, .graph.dark .gtip, .graph.dark .gcard, .graph.dark .gpanel.rel {
      background: rgba(255,255,255,.12); color: #fff; box-shadow: 0 0 0 .5px rgba(255,255,255,.14), 0 14px 40px rgba(0,0,0,.28); }
    .graph:not(.dark) .gddm, .graph:not(.dark) .gres, .graph:not(.dark) .gmenu, .graph:not(.dark) .gtip, .graph:not(.dark) .gcard, .graph:not(.dark) .gpanel.rel {
      background: rgba(255,255,255,.62); color: rgb(40,50,72); box-shadow: 0 0 0 .5px rgba(40,50,72,.08), 0 12px 36px rgba(40,50,72,.12); }
    .graph .gsel { background: rgba(var(--mn-ink),.9); color: #1d2233; }
    .graph:not(.dark) .gsel { color: #fff; }
    /* multi-select menus: a check box on the left; single choice: a tick on the right */
    .graph .gddm .it.multi .box { order: -1; width: 15px; height: 15px; flex: none; border-radius: 4px; box-shadow: inset 0 0 0 1.5px rgba(var(--mn-ink),.4); position: relative; }
    .graph .gddm .it.multi .box.on { background: #fc3d49; box-shadow: none; }
    .graph .gddm .it.multi .box.on::after { content: ''; position: absolute; left: 50%; top: 50%; box-sizing: border-box; width: 5px; height: 9px; border: solid #fff; border-width: 0 1.8px 1.8px 0; transform: translate(-50%, -60%) rotate(45deg); }
    /* related-songs panel: slides out to the left; its handle sits on the middle of its left edge */
    .graph .gpanel.rel { transition: transform .38s cubic-bezier(.22,.8,.24,1), opacity .3s; }
    .graph .gpanel.rel.gone { transform: translateX(calc(-100% - 64px)); opacity: 0; pointer-events: none; }
    .graph .gpanel.rel { left: 44px; }
    .graph .ghandle { position: absolute; left: 10px; top: calc(46px + (100% - var(--mn-player, 0px)) / 2 - 28px); width: 24px; height: 56px; z-index: 5; display: none;
      border: none; background: none !important; box-shadow: none !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
      color: inherit; opacity: .55; cursor: pointer; align-items: center; justify-content: center; padding: 0; transition: opacity .15s, transform .15s; }
    .graph .ghandle:hover { opacity: 1; transform: scale(1.12); }
    .graph.hassel .ghandle { display: inline-flex; }
    .graph.pfold .ghandle { left: 10px; } .graph.pfold .ghandle svg { transform: rotate(180deg); }
    /* filter popovers opened from the graph wear the same dark glass */
    .pop.lt { background: rgba(255,255,255,.62); backdrop-filter: blur(26px) saturate(1.4); -webkit-backdrop-filter: blur(26px) saturate(1.4);
      box-shadow: 0 0 0 .5px rgba(40,50,72,.08), 0 12px 36px rgba(40,50,72,.12); }
    .pop.dk { --mn-ink: 255,255,255; --mn-surface: rgba(255,255,255,.08); background: rgba(255,255,255,.12); color: #fff;
      backdrop-filter: blur(26px) saturate(1.4); -webkit-backdrop-filter: blur(26px) saturate(1.4); box-shadow: 0 0 0 .5px rgba(255,255,255,.14), 0 14px 40px rgba(0,0,0,.28); }
    .pop.dk input { background: rgba(255,255,255,.08); color: #fff; border-color: transparent; }
    .pop.dk input:focus { background: rgba(255,255,255,.14); border-color: rgba(255,255,255,.2); }
    .pop.dk .btn { background: rgba(255,255,255,.12); color: #fff; }
  `;
  const PALETTE = ['#5b8fd1', '#e2a04f', '#53a88f', '#d9736a', '#9583c9', '#c9a84a', '#5cb3cc', '#c9739f', '#86a95c', '#b08668', '#7a8fd6', '#5aa5a0'];
  const NO_COLOR = '#8e97ab';
  // star colours by size of the group, as for real stars by temperature: the biggest blue-white, then white,
  // yellow, orange, and the smallest red. Kept soft (low saturation).
  // colours of real stars (blue-white → white → yellow → orange → red), mixed in RGB so nothing turns green
  const STAR_NIGHT = ['#9db4ff', '#c6d3ff', '#f4f1ff', '#ffe6c2', '#ffc38a', '#ff9474'];
  const STAR_DAY = ['#4f6fd6', '#6f8de0', '#9da3b6', '#d2a24f', '#e07d3e', '#d4503f'];
  // groups are coloured along the visible spectrum, warm for big and cool for small: biggest red → orange → yellow → green → cyan → blue → smallest violet,
  // light and soft (high lightness, low saturation) so neighbouring groups stay apart but nothing shouts
  const starColor = (t, stops) => {
    const h = 275 * Math.max(0, Math.min(1, t));
    return stops === STAR_DAY ? `hsl(${h.toFixed(1)},50%,68%)` : `hsl(${h.toFixed(1)},68%,76%)`;
  };
  const SKY_ICON = {
    sun: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"/></svg>',
    moon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M13.5 9.6A5.6 5.6 0 0 1 6.4 2.5a5.6 5.6 0 1 0 7.1 7.1z"/></svg>',
  };
  // a soft glow per colour, drawn once and stamped for every star
  const glowCache = new Map();
  const glow = (color) => {
    let c = glowCache.get(color);
    if (c) return c;
    c = document.createElement('canvas'); c.width = c.height = 64;
    const x = c.getContext('2d'), g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    // fade to the same colour at zero alpha (fading to transparent black leaves a grey ring on light backgrounds)
    x.fillStyle = color; x.fillRect(0, 0, 1, 1);
    const [r, gg, b] = x.getImageData(0, 0, 1, 1).data; x.clearRect(0, 0, 1, 1);
    g.addColorStop(0, color); g.addColorStop(0.25, color); g.addColorStop(1, `rgba(${r},${gg},${b},0)`);
    x.globalAlpha = 0.9; x.fillStyle = g; x.fillRect(0, 0, 64, 64);
    glowCache.set(color, c);
    return c;
  };
  const ATTR_COLOR = { artist: '#2383e2', genre: '#9065b0', tag: '#448361' };
  const ATTR_LABEL = { artist: '歌手', genre: '曲风', tag: '我的标签' };
  const KIND_REST = { manual: 90, similar: 110, lyrics: 120, feel: 130, artist: 70, album: 60 };
  const KIND_W = { manual: 1, similar: 0.9, cooc: 0.85, lyrics: 0.7, feel: 0.6, artist: 0.5, album: 0.6 };
  const GS_DEFAULT = { scopes: { playlist: true }, view: 'net', time: 'release', kinds: { similar: true, feel: true },
                       minScore: 0.3, size: 'degree', color: 'community', isoNet: false, isoTime: true, panel: true };
  const COLOR_LABEL = { community: '分群', language: '语种', genre: '曲风', decade: '年代', none: '不着色' };
  const SCOPE_LABEL = { playlist: '当前歌单', liked: '我喜欢', all: '全部歌曲' };
  // dot size: any numeric field (missing = 0), scaled by rank among the songs shown, not by the raw number
  const SIZE_BASE = [['degree', '关联数'], ['plays', '播放次数'], ['comments', '评论数'], ['rating', '评分'], ['bpm', 'BPM'], ['duration', '时长']];
  const sizeOpts = () => SIZE_BASE.concat(Props.list.filter((p) => p.type === 'number').map((p) => ['prop:' + p.id, p.name]));
  const SIZE_LABEL = new Proxy({}, { get: (_, k) => (sizeOpts().find((o) => o[0] === k) || [])[1] });
  const LANE_LABEL = { community: '自动分群', language: '语种', genre: '曲风', tag: '我的标签' };
  const DAY = 86400000;

  const Graph = {
    nodes: [], edges: [], byId: new Map(), adj: new Map(), counts: {},
    view: { s: 1, x: 0, y: 0 }, alpha: 0, raf: 0, hover: null, hoverEdge: null, sel: null, link: null, focus: null, q: '', only: null,
    gs: JSON.parse(JSON.stringify(GS_DEFAULT)),
    el() { return overlay().querySelector('.graph'); },

    async open(focus) {
      Pop.close();
      const g0 = overlay().querySelector('.graph');
      if (!g0 || !g0.classList.contains('open')) measurePlayer();
      const root = overlay();
      let g = root.querySelector('.graph');
      if (!g) {
        try {
          const saved = await rpc('get_meta', { key: 'graph_settings' });
          if (saved) {
            Graph.gs = Object.assign(JSON.parse(JSON.stringify(GS_DEFAULT)), saved, { kinds: Object.assign({}, GS_DEFAULT.kinds, saved.kinds || {}) });
            delete Graph.gs.kinds.lyrics; delete Graph.gs.kinds.manual;
            if (!['net', 'time'].includes(Graph.gs.view)) Graph.gs.view = 'net';
            if (!SIZE_LABEL[Graph.gs.size]) Graph.gs.size = 'degree';   // 统一 was removed
            Graph.gs.panel = true;   // the related-songs panel always starts open
          }
        } catch (e) { /* defaults */ }
        if (!Graph.gs.scopes || typeof Graph.gs.scopes !== 'object') Graph.gs.scopes = { [['playlist', 'liked'].includes(Graph.gs.scope) ? Graph.gs.scope : 'all']: true };
        delete Graph.gs.scope;
        if (!COLOR_LABEL[Graph.gs.color]) Graph.gs.color = 'community';
        g = document.createElement('div');
        g.className = 'graph';
        Graph.dark = false;
        g.innerHTML = `<div class="gbg"></div><div class="gbg"></div><div class="gdim"></div><canvas></canvas><canvas class="gtw"></canvas>
          <button class="gclose" data-gact="close" title="收起图谱（Esc）"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M3.5 6 8 10.5 12.5 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
          <button class="ghandle" data-gact="panel" title="收起 / 展开相关歌曲"><svg width="18" height="18" viewBox="0 0 14 14"><path d="M9 2.5 4.5 7 9 11.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
          <div class="gbar"><span class="gseg" data-g="view"></span><span class="gseg small" data-g="timeax"></span>
            <button class="gdd" data-gdd="scope"></button><span class="gfilters"></span><button class="gdd" data-gdd="kinds"></button><button class="gdd" data-gdd="show"></button><button class="gdd" data-gact="iso-toggle"></button>
            <span class="gsp"></span>
            <div class="gsearch"><input type="text" data-gin="q" placeholder="搜索歌名或歌手"><div class="gres"></div></div>
</div>
          <div class="gsel"></div><div class="gtip"></div><div class="gcard"></div>
          <div class="gzoom"><button class="icb" data-gact="zin" title="放大">＋</button><button class="icb" data-gact="zout" title="缩小">－</button><button class="icb" data-gact="fit" title="适应窗口">⤢</button></div>
          <div class="gpanel"></div><div class="gstat"></div><div class="gempty"></div>`;
        root.querySelector('.ui').appendChild(g);
        Graph.bind(g);
      }
      if (!g.classList.contains('open')) {
        clearTimeout(Graph._leaveT); g.classList.remove('leaving');
        g.classList.add('open', 'entering'); void g.offsetHeight; g.classList.remove('entering');
      }
      Graph.applySky();
      Graph._srcList = NCM.currentPlaylist();   // 「当前歌单」= the list the graph was opened from
      Graph.gs.scopes = Graph._srcList ? { playlist: true } : { all: true };   // every opening starts from the list it was opened on
      Graph.only = null; Graph.sel = null; Graph.setBg(null);
      Graph.syncFooter();
      const cur = NCM.currentPlaylist();
      Filter.state.graph = { conds: cur ? JSON.parse(JSON.stringify(Filter.get(cur.id).conds.filter((c) => c.field !== 'ids'))) : [], sort: null, match: cur ? Filter.get(cur.id).match : 'all' };
      Graph.renderChips();
      await Graph.load();
      // every opening starts from the default picture: the whole web, fitted to the window
      Graph.resize(); Graph.fit(); Graph.redraw();
      Graph.refreshLinks();
      if (focus) {
        let n = Graph.byId.get(String(focus));
        if (!n && Graph.gs.view === 'net') { Graph.gs.view = 'time'; await Graph.load(); n = Graph.byId.get(String(focus)); }
        if (n && Graph.visible(n)) { Graph.select(n); if (Graph.gs.view === 'net') { Graph.relMode = 'two'; Graph.setOnly(n); } else Graph.flyTo(n, Math.max(Graph.view.s, 1.2)); }
        else toast('这首歌没有日期与关联，不在图谱中');
      }
    },

    // similar / 听感 links are worked out from the whole library; when new songs or details came in, redo it
    // in the background and redraw, instead of making the graph wait for it
    async refreshLinks() {
      if (Graph._building) return;
      try {
        if (!(await rpc('auto_stale'))) return;
        Graph._building = true; UI.updateStatus();
        await rpc('build_auto_links');
        const g = Graph.el();
        if (g && g.classList.contains('open')) await Graph.reloadKeepSel(false);
      } catch (e) { /* try again next time */ } finally { Graph._building = false; UI.checkFresh(); }
    },
    close() {
      const g = Graph.el(); if (!g) return;
      Covers.dropGraph();
      setTimeout(() => { ToTop.update(); Graph.syncFooter(); }, 0);
      Graph.sel = null; Graph.showCard(null);
      if (Drawer.el() && Drawer.el().classList.contains('open')) Drawer.close();   // the drawer belonged to the graph
      if (g.classList.contains('open')) {
        g.classList.add('leaving'); g.classList.remove('open');
        clearTimeout(Graph._leaveT);
        Graph._leaveT = setTimeout(() => { g.classList.remove('leaving'); Graph.setBg(null); cancelAnimationFrame(Graph.raf); Graph.raf = 0; }, 420);
      }
    },
    // 白天 / 夜晚: follows NetEase's light / dark mode unless chosen with the sun-moon button
    night() { return Theme.dark; },   // 白天 / 夜晚 follow the system (NetEase's light / dark mode)
    applySky() {
      const g = Graph.el(); if (!g) return;
      const dark = Graph.cover || Graph.night();
      g.classList.toggle('dark', dark); g.classList.toggle('day', !Graph.night());
      Graph.dark = dark;
      Graph.syncFooter(); Graph.redraw();
    },
    save() { rpc('set_meta', { key: 'graph_settings', value: Graph.gs }).catch(() => {}); },

    kindsOn() {
      const ks = Object.entries(Graph.gs.kinds).filter(([k, v]) => v && !['manual', 'artist', 'album'].includes(k)).map(([k]) => k);
      for (const p of Props.list.filter((p) => p.type === 'relation')) if (Graph.gs.kinds['prop:' + p.id] !== false) ks.push('prop:' + p.id);
      return [...new Set(ks)];
    },

    async load(keepPositions = true) {
      const gs = Graph.gs, g = Graph.el();
      const showIso = Graph.showIso();
      const req = { kinds: Graph.kindsOn(), min_score: gs.minScore, attrs: [], all_nodes: showIso, scope: 'all' };
      Graph.setStat('加载中…');
      const srcs = await Graph.sources();
      Graph._srcPid = srcs[0];
      const fconds = Filter.get('graph').conds.filter((c) => (c.values && c.values.length) || (c.excl && c.excl.length) || ['none', 'has', 'gte'].includes(c.op)).map(Filter.wire);
      const onlyAll = srcs.length === 1 && String(srcs[0]) === String(Sync.masterId);
      if (fconds.length || !onlyAll) {
        try {
          const lists = await Promise.all(srcs.map((pid) => rpc('filter_ids', { playlist_id: pid, conditions: fconds, match: Filter.get('graph').match || 'all' })));
          req.ids = [...new Set([].concat(...lists))]; req.scope = 'ids';
        } catch (e) { toast(e.message); }
      }
      Graph._filtered = fconds.length;
      if (srcs.length === 1) req.fav_pid = srcs[0];   // 收藏时间 follows the scope like the list does: one list = when it went into that list
      let data;
      try { data = await rpc('graph2', req); } catch (e) { toast(e.message); return; }
      Graph.counts = data.counts || {};
      Graph.favLabel = data.fav_label || '收藏时间';
      const old = keepPositions ? Graph.byId : new Map();
      Graph.adj = new Map();
      for (const [a, b, k] of data.edges) {
        if (!Graph.adj.has(a)) Graph.adj.set(a, new Map());
        if (!Graph.adj.has(b)) Graph.adj.set(b, new Map());
        Graph.adj.get(a).set(b, k); Graph.adj.get(b).set(a, k);
      }
      const R = Math.sqrt(data.nodes.length + 1) * 45;
      Graph.nodes = data.nodes.map((n) => {
        const o = old.get(n.id);
        const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * R;
        return Object.assign(n, { x: o ? o.x : Math.cos(a) * r, y: o ? o.y : Math.sin(a) * r, vx: 0, vy: 0, deg: (Graph.adj.get(n.id) || new Map()).size });
      });
      Graph.byId = new Map(Graph.nodes.map((n) => [n.id, n]));
      Graph.edges = data.edges.map(([a, b, k, sc, info]) => ({ a: Graph.byId.get(a), b: Graph.byId.get(b), k, sc, info })).filter((e) => e.a && e.b);
      Graph.communities();
      Graph.only = null; Graph.relMode = 'direct';
      for (const n of Graph.nodes) n.hidden = !showIso && n.deg === 0;
      Graph.renderChips();
      Graph.renderPanel();
      Graph.applyColors();
      Graph.resize();
      const isoN = Graph.nodes.filter((n) => n.deg === 0).length;
      const isoNote = !showIso && isoN ? ` · 隐藏了 ${isoN} 首没有关联的歌` : '';
      if (gs.view === 'time') {
        Graph.layoutTimeline();
        const shown = Graph.nodes.filter((n) => !n.hidden).length, miss = Graph.nodes.filter((n) => !n.t && !(!showIso && n.deg === 0)).length;
        Graph.setStat(`${shown} 首歌${miss ? ` · ${miss} 首没有${gs.time === 'release' ? '发行日期' : gs.time === 'fav' ? (Graph.favLabel || '收藏时间') : '初听日期'}` : ''}${isoNote}${Graph.scopeLabel()}`);
        g.querySelector('.gempty').innerHTML = shown ? '' : '没有日期数据';
        Graph.alpha = 0; Graph.fit(); Graph.redraw();
        return;
      }
      Graph.axis = null; Graph.lanes = null;
      const songs = Graph.nodes.filter((n) => n.type === 'song' && !n.hidden).length;
      Graph.setStat(`${songs} 首歌 · ${Graph.edges.length} 条关系${isoNote}${Graph.scopeLabel()}`);
      g.querySelector('.gempty').innerHTML = Graph.nodes.length ? '' :
        '没有可显示的关系';
      const fresh = Graph.nodes.filter((n) => !old.has(n.id)).length;
      // lay the web out before it is shown (within a time budget), so it opens calm instead of twitching into place
      if (!keepPositions || fresh > Graph.nodes.length * 0.5) {
        Graph.alpha = 1;
        const t0 = performance.now();
        for (let i = 0; (i < 60 || Graph.alpha > 0.03) && performance.now() - t0 < 500; i++) Graph.tick();
        Graph.fit();
        Graph.alpha = Math.min(Graph.alpha, 0.03);
      } else Graph.alpha = Math.max(Graph.alpha, 0.12);
      Graph.loop();
      clearTimeout(Graph._fitT);
    },
    scopeLabel() { return ' · ' + Graph.scopeNames().join(' + ') + (Graph._filtered ? ' · 已筛选' : ''); },
    scopeNames() { const sc = Graph.gs.scopes || {}; return ['playlist', 'liked', 'all'].filter((k) => sc[k]).map((k) => (k === 'playlist' ? Graph.scopeName || '当前歌单' : SCOPE_LABEL[k])); },

    // ---- grouping & colours
    communities() {
      const songs = Graph.nodes.filter((n) => n.type === 'song');
      const lab = new Map(songs.map((n, i) => [n.id, i]));
      const nb = new Map(songs.map((n) => [n.id, []]));
      for (const e of Graph.edges) if (e.a.type === 'song' && e.b.type === 'song') {
        const w = KIND_W[e.k] || 1;
        nb.get(e.a.id).push([e.b.id, w]); nb.get(e.b.id).push([e.a.id, w]);
      }
      for (let it = 0; it < 12; it++) {
        let changed = 0;
        for (const n of songs.slice().sort(() => Math.random() - 0.5)) {
          const score = new Map();
          for (const [o, w] of nb.get(n.id)) score.set(lab.get(o), (score.get(lab.get(o)) || 0) + w);
          let best = lab.get(n.id), bw = -1;
          for (const [l, w] of score) if (w > bw || (w === bw && l < best)) { best = l; bw = w; }
          if (best !== lab.get(n.id)) { lab.set(n.id, best); changed++; }
        }
        if (!changed) break;
      }
      const groups = new Map();
      for (const n of songs) { const l = lab.get(n.id); if (!groups.has(l)) groups.set(l, []); groups.get(l).push(n); }
      const list = [...groups.values()].sort((a, b) => b.length - a.length);
      Graph._nGroups = list.filter((m) => m.length >= 3).length;
      Graph.groups = list.map((members, i) => {
        const top = (f) => { const cnt = {}; for (const m of members) { const k = f(m); if (k) cnt[k] = (cnt[k] || 0) + 1; } const t = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0]; return t ? t : null; };
        const g = top((m) => m.tag || m.genre), ar = top((m) => (m.artists || '').split(' / ')[0]);
        const label = [g && g[0], ar && ar[1] >= Math.max(2, members.length * 0.15) ? ar[0] : null].filter(Boolean).join(' · ') || '未分类';
        const grouped = members.length >= 3;
        const t = Graph._nGroups > 1 ? i / (Graph._nGroups - 1) : 0;   // 0 = the biggest group
        const color = grouped ? starColor(t, STAR_NIGHT) : NO_COLOR;
        const colorDay = grouped ? starColor(t, STAR_DAY) : '#a3abbb';
        for (const m of members) m.colorDay = colorDay;
        for (const m of members) m.group = i;
        return { color, size: members.length, label };
      });
    },
    applyColors() {
      const mode = Graph.colorMode();
      const pal = (vals) => { const cnt = {}; vals.filter(Boolean).forEach((v) => { cnt[v] = (cnt[v] || 0) + 1; }); const keys = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a]); return { map: new Map(keys.map((k, i) => [k, i < PALETTE.length ? PALETTE[i] : NO_COLOR])), keys, cnt }; };
      const songs = Graph.nodes.filter((n) => n.type === 'song');
      let legend = '';
      const row = (c, l, n) => `<div><i style="background:${c}"></i><span>${esc(l)}</span><span class="lt">${n}</span></div>`;
      if (mode === 'none') {
        for (const n of songs) n.color = PALETTE[0];
      } else if (mode === 'community') {
        for (const n of songs) n.color = Graph.groups[n.group] ? Graph.groups[n.group].color : NO_COLOR;
        legend = Graph.groups.filter((g) => g.size >= 3).slice(0, 10).map((g) => row(g.color, g.label, g.size)).join('');
      } else {
        const val = (n) => (mode === 'decade' ? (n.year ? `${Math.floor(n.year / 10) * 10} 年代` : null) : n[mode]);
        const p = pal(songs.map(val));
        if (mode === 'decade') { p.keys.sort(); p.map = new Map(p.keys.map((k, i) => [k, PALETTE[i % PALETTE.length]])); }
        for (const n of songs) n.color = val(n) ? p.map.get(val(n)) : NO_COLOR;
        const none = songs.filter((n) => !val(n)).length;
        legend = p.keys.slice(0, 10).map((k) => row(p.map.get(k), k, p.cnt[k])).join('') + (none ? row(NO_COLOR, '无', none) : '');
      }
      Graph._legend = legend;
    },
    sizeVal(n, m) {
      const v = m === 'degree' ? n.deg : m === 'plays' ? n.plays : m === 'comments' ? n.comments : m === 'rating' ? n.rating
        : m === 'bpm' ? n.bpm : m === 'duration' ? n.duration : m.startsWith('prop:') ? (n.nums || {})[m.slice(5)] : 0;
      return Number(v) || 0;
    },
    // percentile of each song for the current size field (ties share a rank), recomputed when the songs or the field change
    sizeRank() {
      const m = Graph.gs.size || 'degree';
      if (Graph._rk && Graph._rkFor === Graph.nodes && Graph._rkM === m && Graph._rkN === Graph.edges.length) return Graph._rk;
      const songs = Graph.nodes.filter((n) => n.type === 'song'), vals = songs.map((n) => [n, Graph.sizeVal(n, m)]).sort((a, b) => a[1] - b[1]);
      const rk = new Map(), N = vals.length;
      for (let i = 0; i < N;) {
        let j = i; while (j + 1 < N && vals[j + 1][1] === vals[i][1]) j++;
        const p = N > 1 ? ((i + j) / 2) / (N - 1) : 0.5;
        for (let k = i; k <= j; k++) rk.set(vals[k][0].id, vals[i][1] === 0 ? 0 : p);   // no value: smallest
        i = j + 1;
      }
      Object.assign(Graph, { _rk: rk, _rkFor: Graph.nodes, _rkM: m, _rkN: Graph.edges.length });
      return rk;
    },
    radius(n) {
      if (n.type !== 'song') return 12 + Math.sqrt(n.count || 1) * 3;
      const p = Graph.sizeRank().get(n.id) || 0;
      return Graph.gs.view === 'time' ? 3 + p * 9 : 4 + p * 15;
    },

    // ---- toolbar: scope, relation chips (also the legend), settings
    chipKinds() {
      return []
        .concat(Props.list.filter((p) => p.type === 'relation').map((p) => ['prop:' + p.id, p.name, ['prop:' + p.id]]))
        .concat([['similar', '网易云相似', ['similar']], ['feel', '听感相近', ['feel']]]);
    },
    kindOn(k) { return k.startsWith('prop:') ? Graph.gs.kinds[k] !== false : !!Graph.gs.kinds[k]; },
    // The graph's own filter (pseudo playlist id 'graph'); scopePid tells facets/histograms which songs to count
    filterTarget() { return { id: 'graph', name: '图谱', scopePid: Graph._srcPid || null, trackIds: [], visibleIds: [] }; },
    // the playlists the graph draws from (several can be ticked: they are combined)
    async sources() {
      const sc = Graph.gs.scopes || (Graph.gs.scopes = { all: true });
      const out = [];
      if (sc.playlist) {
        const pl = Graph._srcList || NCM.currentPlaylist();
        if (pl) { Graph.scopeName = pl.name; if (pl.pseudo) await Filter.ensureSynced(pl.id); out.push(pl.id); }
      }
      if (sc.liked) {
        if (!Graph._likedId) { try { const p = (await rpc('get_playlists')).find((x) => x.own && Number(x.special) === 5); Graph._likedId = p && String(p.id); } catch (e) { /* none */ } }
        if (Graph._likedId && !out.includes(Graph._likedId)) out.push(Graph._likedId);
      }
      const master = Sync.masterId || await rpc('get_meta', { key: 'master_id' }).catch(() => null);
      if ((sc.all || !out.length) && master) out.push(String(master));
      return [...new Set(out.map(String))];
    },
    async sourcePid() { return (await Graph.sources())[0]; },
    renderFilter() {
      const g = Graph.el(); if (!g) return;
      const st = Filter.get('graph');
      const n = st.conds.filter(Filter.hasLabel).length;
      const tip = st.conds.filter(Filter.hasLabel).map((c) => F(c.field).label + Filter.chipText(c)).join('\n');
      g.querySelector('.gfilters').innerHTML = `<button class="gdd ${n ? 'gfon' : ''}" data-gact="gfilter-add" title="${esc(tip || '按标签、语种、日期等缩小范围')}"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2.5 4h11M4.5 8h7M6.5 12h3"/></svg>筛选${n ? ` · ${n}${n > 1 ? (st.match === 'any' ? ' 任一' : '') : ''}` : ''}</button>`;
    },
    showIso() { return Graph.gs.view === 'time' ? Graph.gs.isoTime !== false : !!Graph.gs.isoNet; },
    renderChips() {
      const g = Graph.el(), gs = Graph.gs;
      const seg = (act, cur, opts) => opts.map(([k, l, t]) => `<button data-gact="${act}" data-v="${k}" class="${cur === k ? 'on' : ''}" title="${t || ''}">${l}</button>`).join('');
      g.querySelector('[data-g=view]').innerHTML = seg('view', gs.view, [['net', '关系网', '按歌曲之间的关系排布，关系越近靠得越近'], ['time', '时间线', '按准确日期从左到右排开']]);
      g.querySelector('[data-g=timeax]').style.display = 'none';
      const tb = g.querySelector('[data-gact=view][data-v=time]');
      if (tb) {
        // same width in both states: the arrow is always there, just invisible outside the timeline
        tb.innerHTML = `时间线<svg width="9" height="9" viewBox="0 0 10 10" style="margin-left:4px;opacity:${gs.view === 'time' ? '.6' : '0'}"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
        tb.title = gs.view === 'time' ? `横轴：${gs.time === 'listen' ? '第一次听' : gs.time === 'fav' ? (Graph.favLabel || '收藏时间') : '发行日期'}` : '';
      }
      const picked = ['playlist', 'liked', 'all'].filter((k) => (gs.scopes || {})[k]);
      const scopeName = picked.length > 1 ? String(picked.length) : SCOPE_LABEL[picked[0] || 'all'];
      const on = Graph.chipKinds().filter(([, , ks]) => ks.some((k) => Graph.kindOn(k)));
      const caret = '<svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
      g.querySelector('[data-gdd=scope]').innerHTML = `<span class="l">范围</span>${scopeName}${caret}`;
      g.querySelector('[data-gdd=kinds]').innerHTML = `<span class="l">关系</span>${on.length}${caret}`;
      g.querySelector('[data-gdd=show]').innerHTML = `<span class="l">大小</span>${SIZE_LABEL[gs.size] || '关联数'}${caret}`;
      const iso = Graph.showIso();
      const it = g.querySelector('[data-gact=iso-toggle]');
      it.innerHTML = `<span class="l">无关联</span>${iso ? '显示' : '隐藏'}`;
      it.title = iso ? '隐藏无关联的歌' : '显示无关联的歌';
      Graph.renderFilter();
      if (Graph._dd) Graph.openDD(Graph._dd, true);
    },
    closeDD() { const m = Graph.el() && Graph.el().querySelector('.gddm'); if (m) m.remove(); Graph._dd = null; },
    openDD(which, refresh) {
      const g = Graph.el(), gs = Graph.gs;
      if (!refresh && Graph._dd === which) { Graph.closeDD(); return; }
      const old = g.querySelector('.gddm'); if (old) old.remove();
      Graph._dd = which;
      const btn = which === 'timeax' ? g.querySelector('[data-gact=view][data-v=time]') : g.querySelector(`[data-gdd=${which}]`);
      const m = document.createElement('div');
      m.className = 'gddm';
      const radio = (act, cur, opts) => opts.map(([k, l, sub]) => `<div class="it ${cur === k ? 'on' : ''}" data-gact="${act}" data-v="${k}"><span class="rd"></span><span class="t">${l}${sub ? `<span class="sub">${sub}</span>` : ''}</span></div>`).join('');
      const seg = (act, cur, opts) => `<span class="gseg">${opts.map(([k, l]) => `<button data-gact="${act}" data-v="${k}" class="${cur === k ? 'on' : ''}">${l}</button>`).join('')}</span>`;
      if (which === 'timeax') {
        m.innerHTML = radio('time', gs.time, [['release', '发行日期'], ['listen', '第一次听'], ['fav', Graph.favLabel || '收藏时间']]);
      } else if (which === 'scope') {
        const pl = Graph._srcList || NCM.currentPlaylist(), sc = gs.scopes || {};
        m.innerHTML = [['liked', '我喜欢', ''], ['all', '全部歌曲', ''], ['playlist', '当前歌单', pl ? pl.name : '']]
          .map(([k, l, t]) => `<div class="it multi${t ? ' two' : ''}" data-gact="scope" data-v="${k}" title="${esc(t)}"><span class="box ${sc[k] ? 'on' : ''}"></span><span class="t">${l}${t ? `<small>${esc(t)}</small>` : ''}</span></div>`).join('');
      } else if (which === 'kinds') {
        m.innerHTML = Graph.chipKinds().map(([key, label, ks]) => {
          const st = edgeStyle(ks[0]), onK = ks.some((k) => Graph.kindOn(k));
          const n = ks.reduce((a, k) => a + (Graph.counts[k] || 0), 0);
          const extra = key === 'feel' && onK ? `<div class="sl" data-noclose><span>相似度</span><input type="range" min="0" max="0.95" step="0.05" value="${gs.minScore}" data-gin="min" style="--p:${gs.minScore / 0.95 * 100}%"><b data-gpct>${Math.round(gs.minScore * 100)}%</b></div>` : '';
          return `<div class="it multi" data-gchip="${key}"><span class="box ${onK ? 'on' : ''}"></span><i class="ln" style="border-top-color:${st.color}"></i><span class="t">${esc(label)}</span>${onK ? `<span class="n" title="图中有 ${n} 条这种连线">${n} 条</span>` : ''}</div>${extra}`;
        }).join('');
      } else {
        m.innerHTML = radio('size', gs.size, sizeOpts());
      }
      g.appendChild(m);
      const r = btn.getBoundingClientRect(), gr = g.getBoundingClientRect();
      m.style.left = Math.min(r.left - gr.left, gr.width - m.offsetWidth - 12) + 'px';
      m.style.top = (r.bottom - gr.top + 6) + 'px';
    },

    // Bottom-left: with a song selected, the songs related to it (with how similar they are) and what to do with them;
    // otherwise the few settings that matter for the current view.
    renderPanel() {
      const gs = Graph.gs, box = Graph.el().querySelector('.gpanel');
      const seg = (act, cur, opts) => `<span class="gseg">${opts.map(([k, l]) => `<button data-gact="${act}" data-v="${k}" class="${cur === k ? 'on' : ''}">${l}</button>`).join('')}</span>`;
      const n = Graph.sel;
      if (n && n.type === 'song') {
        const direct = Graph.related(n), two = Graph.relMode === 'two';
        const list = two ? Graph.twoStep(n, direct) : direct;
        box.className = 'gpanel rel' + (Graph.gs.panel === false ? ' gone' : '');
        Graph.el().classList.toggle('pfold', Graph.gs.panel === false);
        const cnt2 = Graph._two && Graph._two.id === n.id ? Graph._two.n : Graph.twoStep(n, direct).length;
        box.innerHTML = `<div class="gph">
            <span class="gseg wide2"><button data-gact="relmode" data-v="direct" class="${two ? '' : 'on'}">直接相关 ${direct.length}</button><button data-gact="relmode" data-v="two" class="${two ? 'on' : ''}" title="再加上和这些歌相关的歌">整个团块 ${cnt2}</button></span>
</div>
          <div class="glist">${list.map((r) => `<div class="gi" data-gpick="${esc(String(r.node.id))}">
              ${r.node.cover ? Covers.html(r.node.cover, Covers.S) : '<span class="ph"></span>'}
              <div class="t"><div class="nm">${esc(r.node.name)}</div><div class="ar">${esc(r.node.artists || '')}</div></div>
              <div class="ks">${r.via ? `<span class="k via" title="通过「${esc(r.via.name)}」间接相关">经由 ${esc(r.via.name.length > 8 ? r.via.name.slice(0, 7) + '…' : r.via.name)}</span>` : r.kinds.map((k) => `<span class="k" style="--c:${edgeStyle(k.k).color}">${esc(edgeStyle(k.k).label)}${k.pct != null ? ` <b>${k.pct}%</b>` : k.rank != null ? ` <b>第${k.rank}位</b>` : k.lists ? ` <b>${k.lists}个歌单</b>` : ''}</span>`).join('')}</div>
            </div>`).join('') || '<div class="gempty2">没有相关的歌</div>'}</div>
          ${list.length ? `<div class="gpa grid gfoot">
              <button class="pbtn primary" data-gact="play-set" title="用这些歌替换当前的播放列表">▶ 播放这 ${list.length + 1} 首</button>
              <button class="pbtn" data-gact="queue-set" title="加到当前播放列表的末尾">≡ 加入播放列表</button>
              <button class="pbtn" data-gact="newpl-set">＋ 新建歌单</button>
              <button class="pbtn" data-gact="add-set">♫ 加入歌单</button></div>` : ''}`;
        return;
      }
      box.className = 'gpanel';
      box.innerHTML = '';
    },
    // songs two steps away (related to the related songs), after the direct ones
    twoStep(n, direct) {
      const seen = new Set([n.id, ...direct.map((r) => r.node.id)]);
      const out = direct.slice();
      for (const r of direct) {
        for (const [oid] of Graph.adj.get(r.node.id) || new Map()) {
          if (seen.has(oid)) continue;
          const o = Graph.byId.get(oid);
          if (!o || !Graph.visible(o) && !(Graph.only && Graph.only.has(oid)) || o.type !== 'song' || o.hidden) continue;
          seen.add(oid);
          out.push({ node: o, kinds: [], via: r.node, score: 0 });
        }
      }
      Graph._two = { id: n.id, n: out.length };
      return out;
    },
    // neighbours of a song with the strongest link first; percentages for the scored kinds
    related(n) {
      const by = new Map();
      for (const e of Graph.edges) {
        if (e.a !== n && e.b !== n) continue;
        const o = e.a === n ? e.b : e.a;
        if (!Graph.visible(o) || o.type !== 'song') continue;
        if (!by.has(o.id)) by.set(o.id, { node: o, kinds: [], score: 0 });
        const r = by.get(o.id);
        r.kinds.push({ k: e.k, pct: e.k === 'feel' && e.sc != null ? Math.round(e.sc * 100) : null, rank: e.k === 'similar' && e.sc != null ? Math.round((1 - e.sc) * 25) + 1 : null,
          lists: e.k === 'cooc' ? Number((String(e.info || '').match(/(\d+) 个/) || [])[1]) || null : null });
        r.score += (KIND_W[e.k] || 1) * ((e.k === 'feel' || e.k === 'similar' || e.k === 'cooc') && e.sc != null ? e.sc : 1);
      }
      return [...by.values()].sort((a, b) => b.score - a.score);
    },
    setStat(t) { Graph._stat = t; const e = Graph.el().querySelector('.gstat'); if (e) e.textContent = t; },
    colorMode() { return 'community'; },

    resize() {
      const c = Graph.el().querySelector('canvas');
      const dpr = window.devicePixelRatio || 1;
      c.width = c.clientWidth * dpr; c.height = c.clientHeight * dpr;
      Graph.dpr = dpr;
    },
    visible(n) { return !n.hidden && (!Graph.only || Graph.only.has(n.id)); },
    tween(target, ms = 320) {
      const from = Object.assign({}, Graph.view), t0 = performance.now();
      cancelAnimationFrame(Graph._tw);
      const step = (t) => {
        const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
        Graph.view = { s: from.s + (target.s - from.s) * e, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e };
        Graph.draw();
        if (k < 1) Graph._tw = requestAnimationFrame(step);
      };
      Graph._tw = requestAnimationFrame(step);
    },
    flyTo(n, s, now) {
      const c = Graph.el().querySelector('canvas');
      const sc = s || Math.max(Graph.view.s, 1.4);
      const g = Graph.el(), d = Drawer.el && Drawer.el();
      const left = g.classList.contains('hassel') ? Graph.panelRight() : 0, right = c.clientWidth - (d && d.classList.contains('open') ? 400 : 0);
      const to = { s: sc, x: (left + right) / 2 - n.x * sc, y: (c.clientHeight - Graph.playerH()) / 2 - 40 - n.y * sc };
      if (now) { Graph.view = to; Graph.redraw(); } else Graph.tween(to);
    },
    zoomBy(k) {
      const c = Graph.el().querySelector('canvas'), cx = c.clientWidth / 2, cy = c.clientHeight / 2;
      const s = Math.min(4, Math.max(0.05, Graph.view.s * k));
      Graph.tween({ s, x: cx - (cx - Graph.view.x) * (s / Graph.view.s), y: cy - (cy - Graph.view.y) * (s / Graph.view.s) }, 220);
    },
    select(n) {
      // 整个团块 stays on when another song is picked: the cluster is worked out again around the new song
      const keepTwo = Graph.relMode === 'two' && n && n.type === 'song';
      if (Graph.relMode === 'two' && !keepTwo) { Graph.only = null; Graph.relMode = 'direct'; }
      Graph.sel = n || null;
      if (keepTwo) Graph.setOnly(n, false);
      if (!n) { Graph.link = null; const t = Graph.el().querySelector('.gsel'); if (t) t.style.display = 'none'; if (Drawer.el() && Drawer.el().classList.contains('open')) Drawer.close(); }
      Graph.showCard(n); Graph.setBg(n && n.type === 'song' ? n : null); Graph.redraw();
      if (n && n.type === 'song' && Drawer.el() && Drawer.el().classList.contains('open') && Drawer.song && String(Drawer.song.id) !== String(n.id)) Drawer.open(n.id, null);
    },
    playerH() { return parseFloat(ovRoot && ovRoot.host.style.getPropertyValue('--mn-player')) || 0; },
    footer() { return document.querySelector('footer[class*=should-hide-under-vinyl-mode]') || document.querySelector('footer'); },
    // NetEase's player bar floats above the open graph; see-through while the blurred cover is showing
    syncFooter() {
      const f = Graph.footer(), g = Graph.el();
      const open = !!(g && g.classList.contains('open')) && !Graph._behind;
      document.documentElement.classList.toggle('mn-graph-open', open);   // NetEase's side sheets (play queue) go above it too
      if (!f) return;
      f.classList.toggle('mn-above', open);
      f.classList.toggle('mn-onart', open && !!Graph.dark);   // on the night sky / a cover, the player bar goes see-through
    },
    // NetEase's own play page (the vinyl page) opened from the player bar goes on top of our panels
    watchVinyl() {
      let st = null;
      try { st = NCM.store().getState(); } catch (e) { /* not ready: the page container below still works */ }
      const v = st && st['page:vinylPage'];
      // 'closing' already counts as closed: the graph must be back (underneath) while the play page slides away
      const box = document.querySelector('[class*=VinylPageContainer]');
      const opened = v && v.pageState ? (v.pageState === 'opening' || v.pageState === 'opened') : !!(box && getComputedStyle(box).display !== 'none');
      if (opened === !!Graph._behind) return;
      Graph._behind = opened;
      // slip under the play page (z-index 1000) instead of vanishing, so its open/close animation runs over the
      // graph and the home page never flashes through; hide completely once it is fully open
      const ui = ovRoot && ovRoot.querySelector('.ui');
      clearTimeout(Graph._vt);
      if (ui) {
        if (opened) {
          ui.classList.add('under');
          Graph._vt = setTimeout(() => { if (Graph._behind) ovRoot.host.style.display = 'none'; }, 800);
        } else {
          ovRoot.host.style.display = '';
          Graph._vt = setTimeout(() => { if (!Graph._behind) ui.classList.remove('under'); }, 700);
        }
      }
      Graph.syncFooter();
    },
    // blurred album cover behind everything while a song is selected (crossfades between songs)
    setBg(n) {
      const g = Graph.el(); if (!g) return;
      const layers = g.querySelectorAll('.gbg');
      if (!n || !n.cover) {
        layers.forEach((l) => l.classList.remove('on'));
        Graph.cover = false; Graph._bgId = null; Graph.applySky(); return;
      }
      if (Graph._bgId === n.id) return;
      Graph._bgId = n.id;
      const show = (e) => {
        if (Graph._bgId !== n.id || e.state !== 'ok') return;
        Graph._bgi = (Graph._bgi || 0) ^ 1;
        const on = layers[Graph._bgi], off = layers[Graph._bgi ^ 1];
        on.style.backgroundImage = `url("${e.src}")`;
        on.classList.add('on'); off.classList.remove('on');
        g.classList.add('dark'); Graph.dark = true; Graph.cover = true; Graph.redraw(); Graph.syncFooter();
      };
      Covers.want(n.cover, Covers.S, 2, show);   // blurred this much, the small picture looks the same
    },
    async reloadKeepSel(refit) {
      const id = Graph.sel && Graph.sel.id;
      await Graph.load(!refit);
      const n = id && Graph.byId.get(id);
      if (n && Graph.visible(n)) { Graph.sel = n; Graph.showCard(n); } else Graph.select(null);
      // a song is selected: open the new view around it (1.4×), not on the whole web
      if (refit) { if (Graph.sel) Graph.flyTo(Graph.sel, 1.4, true); else Graph.fit(); }
      Graph.redraw();
    },
    // "只看它的关联": the song plus everything within two steps of it
    setOnly(n, refit = true) {
      if (!n) { Graph.only = null; Graph.relMode = 'direct'; Graph.redraw(); Graph.fit(true); Graph.showCard(Graph.sel); return; }
      const keep = new Set([n.id]);
      let frontier = [n.id];
      for (let d = 0; d < 2; d++) {
        const nxt = [];
        for (const id of frontier) for (const [o] of Graph.adj.get(id) || new Map()) if (!keep.has(o)) { keep.add(o); nxt.push(o); }
        frontier = nxt;
      }
      Graph.only = keep;
      Graph.redraw(); if (refit) Graph.fit(true); Graph.showCard(n);
    },
    // frame the open cluster (整个团块) or fly to the song (直接相关)
    focusSel(n, scale) {
      if (Graph.relMode === 'two' && Graph.only) Graph.fit(true, [...Graph.only].map((id) => Graph.byId.get(id)).filter((x) => x && Graph.visible(x)));
      else Graph.flyTo(n, scale);
    },
    fit(animate, nodes) {
      const c = Graph.el().querySelector('canvas');
      const w = c.clientWidth, h = c.clientHeight - Graph.playerH();
      const list = nodes || Graph.nodes.filter((n) => Graph.visible(n));
      if (!list.length) { Graph.view = { s: 1, x: w / 2, y: h / 2 }; return; }
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      if (Graph.gs.view === 'net' && !nodes && list.length > 30) {
        // frame the body of the cluster: a few stray songs far out shouldn't shrink everything else
        const xs = list.map((n) => n.x).sort((a, b) => a - b), ys = list.map((n) => n.y).sort((a, b) => a - b);
        const q = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.round(p * (arr.length - 1))))];
        x0 = q(xs, 0.01); x1 = q(xs, 0.99); y0 = q(ys, 0.01); y1 = q(ys, 0.99);
      } else for (const n of list) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y); }
      const padL = Graph.lanes ? 120 : 80;
      const room = Graph.gs.view === 'net' && !nodes ? 0.82 : 1;   // the cluster sits with some sky around it
      const s = Math.min(1.8, Math.max(0.05, room * Math.min((w - padL - 80) / Math.max(1, x1 - x0), (h - 230) / Math.max(1, y1 - y0))));
      const target = { s, x: padL + (w - padL - 80) / 2 - ((x0 + x1) / 2) * s, y: h / 2 - 10 - ((y0 + y1) / 2) * s };
      if (animate) Graph.tween(target); else Graph.view = target;
    },

    // ---- physics (Barnes–Hut repulsion + springs)
    tick() {
      const N = Graph.nodes.filter((n) => !n.hidden), a = Graph.alpha;
      if (!N.length || Graph.gs.view === 'time') { Graph.alpha = 0; return; }
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of N) { if (n.x < x0) x0 = n.x; if (n.y < y0) y0 = n.y; if (n.x > x1) x1 = n.x; if (n.y > y1) y1 = n.y; }
      const size = Math.max(x1 - x0, y1 - y0) + 1;
      const root = { x: x0, y: y0, s: size, m: 0, cx: 0, cy: 0, kids: null, n: null };
      const insert = (q, n, depth) => {
        if (q.m === 0 && !q.kids) { q.n = n; q.m = 1; q.cx = n.x; q.cy = n.y; return; }
        if (!q.kids) {
          if (depth > 18) { q.cx = (q.cx * q.m + n.x) / (q.m + 1); q.cy = (q.cy * q.m + n.y) / (q.m + 1); q.m++; return; }
          q.kids = [null, null, null, null];
          const o = q.n; q.n = null;
          q.m = 0; q.cx = 0; q.cy = 0;
          insertKid(q, o, depth);
        }
        insertKid(q, n, depth);
      };
      const insertKid = (q, n, depth) => {
        const h = q.s / 2, i = (n.x >= q.x + h ? 1 : 0) + (n.y >= q.y + h ? 2 : 0);
        if (!q.kids[i]) q.kids[i] = { x: q.x + (i & 1 ? h : 0), y: q.y + (i & 2 ? h : 0), s: h, m: 0, cx: 0, cy: 0, kids: null, n: null };
        insert(q.kids[i], n, depth + 1);
        q.cx = (q.cx * q.m + n.x) / (q.m + 1); q.cy = (q.cy * q.m + n.y) / (q.m + 1); q.m++;
      };
      for (const n of N) insert(root, n, 0);
      const K = 2600 * a;
      const repel = (q, n) => {
        if (!q || q.m === 0 || q.n === n) return;
        let dx = q.cx - n.x, dy = q.cy - n.y, d2 = dx * dx + dy * dy;
        if (q.kids && (q.s * q.s) / (d2 + 1) > 0.64) { for (const k of q.kids) repel(k, n); return; }
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
        if (d2 > 640000) return;
        const f = (K * q.m) / d2, d = Math.sqrt(d2);
        n.vx -= (dx / d) * f; n.vy -= (dy / d) * f;
      };
      // a little disorder, like a real star field: each song pushes with its own strength and each line has its own length
      // (fixed per song / per pair, so the layout is still stable)
      for (const n of N) {
        if (n._c == null) { let h = 2166136261; for (const ch of String(n.id) + '#') h = Math.imul(h ^ ch.charCodeAt(0), 16777619); n._c = 0.3 + 1.5 * (((h >>> 0) % 1000) / 1000) ** 1.6; }
        const vx = n.vx, vy = n.vy;
        repel(root, n);
        n.vx = vx + (n.vx - vx) * n._c; n.vy = vy + (n.vy - vy) * n._c;
      }
      for (const e of Graph.edges) {
        const p = e.a, q = e.b;
        if (p.hidden || q.hidden) continue;
        const dx = q.x - p.x, dy = q.y - p.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
        const isAttr = e.k.startsWith('attr:');
        if (e._r == null) { let h = 2166136261; for (const ch of String(p.id) + '|' + q.id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); e._r = 0.45 + 1.1 * (((h >>> 0) % 1000) / 1000); }
        const rest = (isAttr ? 90 + Math.sqrt((q.count || p.count || 1)) * 6 : (KIND_REST[e.k] || 90)) * e._r;
        const f = (d - rest) * 0.05 * a * (isAttr ? 0.25 / Math.sqrt(q.count || p.count || 1) : (KIND_W[e.k] || 1));
        const fx = (dx / d) * f, fy = (dy / d) * f;
        p.vx += fx; p.vy += fy; q.vx -= fx; q.vy -= fy;
      }
      for (const n of N) {
        const gr = n.deg ? 0.005 : 0.018;   // songs with no lines are held closer, as a halo, instead of drifting off
        n.vx -= n.x * gr * a; n.vy -= n.y * gr * a;
        if (n === Graph.dragNode) { n.vx = n.vy = 0; continue; }
        n.vx *= 0.6; n.vy *= 0.6;
        n.x += n.vx; n.y += n.vy;
      }
      Graph.alpha *= 0.985;
    },

    // Time view: x is the exact date, one row per group, dots stacked so none overlap. No physics, so positions are exact.
    layoutTimeline() {
      const gs = Graph.gs, key = gs.time === 'release' ? 'release' : gs.time === 'fav' ? 'fav' : 'listen_ms';
      const songs = Graph.nodes.filter((n) => n.type === 'song');
      const dated = [];
      for (const n of songs) { const t = Number(n[key]) || 0; n.t = t > 366 * DAY ? t : 0; n.hidden = !n.t; if (n.t) dated.push(n); }
      if (!dated.length) { Graph.axis = null; Graph.lanes = []; return; }
      let t0 = Infinity, t1 = -Infinity;
      for (const n of dated) { if (n.t < t0) t0 = n.t; if (n.t > t1) t1 = n.t; }
      const y0 = new Date(t0).getFullYear(), y1 = new Date(t1).getFullYear() + 1;
      t0 = new Date(y0, 0, 1).getTime(); t1 = new Date(y1, 0, 1).getTime();
      const years = y1 - y0;
      const W = Math.max(1400, Math.min(9000, Math.sqrt(dated.length) * 150, years * 260));
      const X = (t) => ((t - t0) / (t1 - t0) - 0.5) * W;
      Graph.axis = { t0, t1, W, X, y0, y1 };
      // one row: every dot sits exactly on its date and is pushed up/down only as far as needed to not overlap
      dated.sort((a, b) => a.t - b.t);
      const placed = [];   // [x, y, r]
      let start = 0, maxR = 0;
      for (const n of dated) {
        const r = Graph.radius(n);
        n.x = X(n.t);
        maxR = Math.max(maxR, r);
        while (start < placed.length && placed[start][0] < n.x - (r + maxR + 2)) start++;
        let y = 0;
        for (let step = 0; step < 800; step++) {
          y = step === 0 ? 0 : (step % 2 ? 1 : -1) * Math.ceil(step / 2) * (r + 1);
          let ok = true;
          for (let i = start; i < placed.length; i++) {
            const p = placed[i], need = r + p[2] + 1.5;
            if (Math.abs(p[1] - y) < need && Math.hypot(p[0] - n.x, p[1] - y) < need) { ok = false; break; }
          }
          if (ok) break;
        }
        placed.push([n.x, y, r]);
        n.y = y; n.vx = n.vy = 0;
      }
      Graph.lanes = [];
    },

    loop() {
      if (Graph.raf) return;
      const step = () => {
        Graph.raf = 0;
        if (!Graph.el().classList.contains('open')) return;
        if (Graph.alpha > 0.01 || Graph.dragNode) Graph.tick();
        Graph.draw();
        if (Graph.alpha > 0.01 || Graph.dragNode || Graph.dirty) { Graph.dirty = false; Graph.raf = requestAnimationFrame(step); }
      };
      Graph.raf = requestAnimationFrame(step);
    },
    redraw() { Graph.dirty = true; Graph.loop(); },
    // two-finger scrolling: the trackpad's steps are eased in over a few frames, so the picture flows instead of stepping
    smoothPan(dx, dy) {
      const p = Graph._sp || (Graph._sp = { x: 0, y: 0, r: 0 });
      p.x += dx; p.y += dy;
      if (p.r) return;
      const step = () => {
        const kx = p.x * 0.35, ky = p.y * 0.35;
        Graph.view.x += kx; Graph.view.y += ky; p.x -= kx; p.y -= ky;
        if (Math.abs(p.x) < 0.3 && Math.abs(p.y) < 0.3) { Graph.view.x += p.x; Graph.view.y += p.y; p.x = p.y = 0; p.r = 0; }
        else p.r = requestAnimationFrame(step);
        Graph.redraw();
      };
      p.r = requestAnimationFrame(step);
    },
    // zooming is eased in the same way, around the point under the cursor. `d`: how far, as a logarithm of the scale
    smoothZoom(d, mx, my) {
      const p = Graph._sz || (Graph._sz = { d: 0, r: 0 });
      p.d += d; p.mx = mx; p.my = my;
      if (p.r) return;
      const step = () => {
        const k = Math.abs(p.d) < 0.004 ? p.d : p.d * 0.35, v = Graph.view;
        const s = Math.min(4, Math.max(0.05, v.s * Math.exp(k)));
        v.x = p.mx - (p.mx - v.x) * (s / v.s); v.y = p.my - (p.my - v.y) * (s / v.s); v.s = s;
        p.d -= k;
        p.r = p.d && Graph.el().classList.contains('open') ? requestAnimationFrame(step) : 0;
        if (!p.r) p.d = 0;
        Graph.redraw();
      };
      p.r = requestAnimationFrame(step);
    },
    // momentum after a pan: velocity in px/ms, eased out over roughly half a second
    glide(vx, vy) {
      cancelAnimationFrame(Graph._glideR); Graph._glideR = 0;
      const sp = Math.hypot(vx, vy);
      if (sp < 0.05) return;
      const k = Math.min(1, 3 / sp); vx *= k; vy *= k;   // cap the speed
      let last = performance.now();
      const step = (t) => {
        const dt = Math.min(40, t - last); last = t;
        Graph.view.x += vx * dt; Graph.view.y += vy * dt;
        const f = Math.pow(0.9, dt / 16); vx *= f; vy *= f;
        Graph.redraw();
        if (Math.hypot(vx, vy) > 0.02 && Graph.el().classList.contains('open')) Graph._glideR = requestAnimationFrame(step); else Graph._glideR = 0;
      };
      Graph._glideR = requestAnimationFrame(step);
    },

    // the picture for a dot on screen: the small one first, a sharper one when it is drawn big. `far`: from the middle of the screen
    img(n, pr, px, far) {
      if (!n.cover) return null;
      const small = Covers.entry(n.cover, Covers.S), e = px > 120 && small.state === 'ok' ? Covers.entry(n.cover, Covers.L) : small;
      if (e.state !== 'ok' && !(e.state === 'fail' && Date.now() - e.at < Covers.RETRY)) {
        e.far = far;
        Covers.want(n.cover, e.px, pr, e.asked ? null : () => { e.asked = false; if (!dead) Graph.redraw(); });
        e.asked = e.state === 'wait' || e.state === 'load';
      }
      return e.img || small.img;
    },

    // the night sky behind the graph, in layers that drift a little as the graph is moved (far ones least):
    // a painted backdrop of milky band and nebulae (slightly larger than the window), then stars drawn per frame
    paintSky(W, H, dpr) {
      const M = 0.12, BW = W * (1 + 2 * M), BH = H * (1 + 2 * M);   // margin so the backdrop can shift without showing an edge
      const cv = document.createElement('canvas'); cv.width = Math.round(BW * dpr); cv.height = Math.round(BH * dpr);
      const x = cv.getContext('2d'); x.scale(dpr, dpr);
      let seed = 7;
      const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
      const blob = (cx, cy, rx, ry, rot, col, a) => {
        x.save(); x.translate(cx, cy); x.rotate(rot); x.scale(1, ry / rx);
        const g = x.createRadialGradient(0, 0, 0, 0, 0, rx);
        g.addColorStop(0, `rgba(${col},${a})`); g.addColorStop(0.45, `rgba(${col},${a * 0.45})`); g.addColorStop(1, `rgba(${col},0)`);
        x.fillStyle = g; x.beginPath(); x.arc(0, 0, rx, 0, Math.PI * 2); x.fill(); x.restore();
      };
      x.globalCompositeOperation = 'lighter';
      const band = (t) => [BW * (-0.05 + t * 1.1), BH * (0.82 - t * 0.7)];
      for (let i = 0; i < 18; i++) {
        const t = i / 17, [cx, cy0] = band(t), cy = cy0 + (rnd() - 0.5) * BH * 0.12;
        blob(cx, cy, BW * (0.14 + rnd() * 0.1), BH * (0.06 + rnd() * 0.06), -0.42 + (rnd() - 0.5) * 0.3, rnd() < 0.5 ? '96,120,230' : '120,150,240', 0.06 + rnd() * 0.04);
      }
      // a few dark lanes along the band, so it doesn't read as a smooth airbrush
      x.globalCompositeOperation = 'source-over';
      for (let i = 0; i < 6; i++) { const [cx, cy] = band(0.15 + rnd() * 0.7); blob(cx, cy + (rnd() - 0.5) * BH * 0.04, BW * (0.05 + rnd() * 0.06), BH * 0.015, -0.42, '6,10,28', 0.35); }
      x.globalCompositeOperation = 'lighter';
      blob(BW * 0.78, BH * 0.2, BW * 0.24, BH * 0.18, 0.5, '150,90,220', 0.1);
      blob(BW * 0.84, BH * 0.27, BW * 0.12, BH * 0.09, -0.3, '230,110,170', 0.06);
      blob(BW * 0.17, BH * 0.74, BW * 0.22, BH * 0.15, -0.4, '60,170,200', 0.07);
      blob(BW * 0.1, BH * 0.2, BW * 0.16, BH * 0.12, 0.2, '90,100,220', 0.06);
      blob(BW * 0.5, BH * 0.95, BW * 0.38, BH * 0.11, 0, '70,90,200', 0.05);
      // a fine grain of unresolved stars baked into the band (these don't move on their own)
      for (let i = 0; i < Math.round(BW * BH / 1800); i++) {
        const [cx, cy] = band(rnd());
        x.fillStyle = '#fff'; x.globalAlpha = 0.05 + rnd() * 0.12;
        x.fillRect(cx + (rnd() - 0.5) * BW * 0.12, cy + (rnd() - 0.5) * BH * 0.2, 0.6, 0.6);
      }
      x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
      // the stars: each with its own depth, drawn every frame
      const stars = [];
      const n = Math.round(W * H / 2400);
      for (let i = 0; i < n; i++) {
        let px = rnd() * W, py = rnd() * H;
        if (i % 3 === 0) { const t = rnd(); px = W * (-0.05 + t * 1.1) + (rnd() - 0.5) * W * 0.08; py = H * (0.82 - t * 0.7) + (rnd() - 0.5) * H * 0.16; }
        const big = false, tint = rnd(); rnd();   // (no bright, haloed stars: they look too much like songs)
        stars.push({ x: px, y: py, r: big ? 0.9 + rnd() * 0.8 : 0.35 + rnd() * 0.55, a: big ? 0.6 + rnd() * 0.4 : 0.12 + rnd() * 0.5,
                     c: tint < 0.15 ? '#ffe2c8' : tint < 0.35 ? '#c8d6ff' : '#ffffff', d: big ? 0.05 + rnd() * 0.04 : 0.012 + rnd() * 0.035, g: big });
      }
      return { cv, M, stars };
    },
    // night: a misty nebula around the songs — one soft cloud per group (a hint of its colour mixed into white), plus a pale veil over the whole web
    drawHaze(ctx, s, dimmed) {
      const acc = new Map();
      let ax = 0, ay = 0, an = 0;
      for (const n of Graph.nodes) {
        if (n.type !== 'song' || !Graph.visible(n)) continue;
        ax += n.x; ay += n.y; an++;
        if (n.group == null || !Graph.groups || !Graph.groups[n.group] || Graph.groups[n.group].size < 3) continue;
        let g = acc.get(n.group); if (!g) acc.set(n.group, g = { x: 0, y: 0, xx: 0, yy: 0, n: 0 });
        g.x += n.x; g.y += n.y; g.xx += n.x * n.x; g.yy += n.y * n.y; g.n++;
      }
      if (!an) return;
      const k = dimmed ? 0.45 : 1;
      const cloud = (cx, cy, r, col, a) => {
        const gr = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
        gr.addColorStop(0, `rgba(${col},${a})`); gr.addColorStop(0.5, `rgba(${col},${a * 0.45})`); gr.addColorStop(1, `rgba(${col},0)`);
        ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
      };
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'lighter';
      // the veil: centred on the whole web, as wide as its spread
      let vx = 0, vy = 0; const cx = ax / an, cy = ay / an;
      for (const n of Graph.nodes) if (n.type === 'song' && Graph.visible(n)) { vx += (n.x - cx) ** 2; vy += (n.y - cy) ** 2; }
      const R0 = Math.max(80, Math.sqrt((vx + vy) / an) * 1.9);
      cloud(cx, cy, R0, '170,185,235', 0.04 * k);
      for (const [gi, g] of acc) {
        const mx = g.x / g.n, my = g.y / g.n;
        const sd = Math.sqrt(Math.max(0, g.xx / g.n - mx * mx + g.yy / g.n - my * my));
        const col = Graph.groups[gi].color, m = /hsl\(([\d.]+)/.exec(col);
        const tint = m ? Graph.hazeTint(Number(m[1])) : '210,220,255';
        cloud(mx, my, Math.max(40, sd * 1.7), tint, Math.min(0.07, 0.035 + g.n / 1500) * k);
      }
      ctx.globalCompositeOperation = 'source-over';
    },
    // a group's colour, mostly washed towards white, for its cloud
    hazeTint(h) {
      const key = Math.round(h); if ((Graph._tint || (Graph._tint = {}))[key]) return Graph._tint[key];
      const c = document.createElement('canvas').getContext('2d'); c.fillStyle = `hsl(${h},70%,72%)`;
      const v = c.fillStyle, n = parseInt(v.slice(1), 16), mix = (x) => Math.round(x * 0.45 + 235 * 0.55);
      return (Graph._tint[key] = `${mix(n >> 16)},${mix((n >> 8) & 255)},${mix(n & 255)}`);
    },
    drawSky(ctx, W, H, dpr) {
      const sky = Graph._sky, { x: vx, y: vy, s } = Graph.view;
      const ox = vx - W / 2, oy = vy - H / 2, zl = Math.log(Math.max(0.05, s));
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1;
      // backdrop: drifts by a tiny fraction of the pan, never past its margin
      const mx = sky.M * W, my = sky.M * H, cl = (v, m) => Math.max(-m, Math.min(m, v));
      ctx.drawImage(sky.cv, Math.round((-mx + cl(ox * 0.025, mx)) * dpr), Math.round((-my + cl(oy * 0.025, my)) * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const wrap = (v, m) => ((v % m) + m) % m, calm = Graph.still();
      for (const st of sky.stars) {
        // nearer stars move more, and spread a little when zooming in
        const k = 1 + zl * st.d * 1.5;
        const px = st.px = wrap(W / 2 + (st.x - W / 2) * k + ox * st.d * 2, W), py = st.py = wrap(H / 2 + (st.y - H / 2) * k + oy * st.d * 2, H);
        ctx.globalAlpha = calm || !Graph.twinkler(st, 0.6) ? st.a : st.a * 0.5;   // the rest of its light comes and goes: see twinkle() ctx.fillStyle = st.c;
        if (st.g) {
          ctx.globalAlpha = st.a * 0.22; ctx.drawImage(glow(st.c), px - st.r * 6, py - st.r * 6, st.r * 12, st.r * 12);
          ctx.globalAlpha = st.a;
        }
        ctx.beginPath(); ctx.arc(px, py, st.r, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;
    },

    // ---- twinkling: a thin layer over the graph, so the graph itself needn't be drawn again for it.
    // Only the background stars, and about three in five of them: each breathes at its own pace (two waves that
    // never line up), the rest stay still. The songs don't twinkle: with so many of them it gets restless.
    still() { return !!(Graph._rm || (Graph._rm = window.matchMedia('(prefers-reduced-motion: reduce)'))).matches; },
    twinkling() { return !dead && Graph.dark && !Graph.cover && !Graph.still() && Graph.el().classList.contains('open'); },
    twinkler(o, share) { if (o._tk == null) o._tk = Math.random(); return o._tk < share; },
    wave(o, t) {
      if (o._w1 == null) { o._w1 = 0.35 + Math.random() * 0.65; o._w2 = 0.9 + Math.random() * 1.1; o._p1 = Math.random() * 6.283; o._p2 = Math.random() * 6.283; }
      return Math.sin(t * o._w1 + o._p1) * 0.6 + Math.sin(t * o._w2 + o._p2) * 0.4;
    },
    twinkle() {
      const on = Graph.twinkling();
      if (!on) { if (Graph._twOn) { Graph._twOn = false; const c = Graph.el().querySelector('.gtw'); c.width = c.width; } return; }
      Graph.drawTwinkle();
      if (Graph._twR) return;
      let last = performance.now();
      const step = (now) => {
        Graph._twR = 0;
        if (!Graph.twinkling()) { Graph.twinkle(); return; }
        if (now - last >= 40) { last = now; Graph.drawTwinkle(); }   // about 24 a second is plenty for something this slow
        Graph._twR = requestAnimationFrame(step);
      };
      Graph._twR = requestAnimationFrame(step);
    },
    drawTwinkle() {
      const main = Graph.el().querySelector('canvas'), c = Graph.el().querySelector('.gtw'), ctx = c.getContext('2d'), dpr = Graph.dpr || 1;
      if (c.width !== main.width || c.height !== main.height) { c.width = main.width; c.height = main.height; }
      Graph._twOn = true;
      const t = performance.now() / 1000;
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, c.width, c.height);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const st of (Graph._sky && Graph._sky.stars) || []) {
        if (!Graph.twinkler(st, 0.6)) continue;
        const v = Graph.wave(st, t);
        if (v <= 0 || st.px == null) continue;
        // these stars are under a pixel or two wide: without a little glow at the brightest moment nobody would see it
        const g = st.r * 5;
        ctx.globalAlpha = 0.45 * v * v; ctx.drawImage(glow(st.c), st.px - g, st.py - g, g * 2, g * 2);
        ctx.globalAlpha = Math.min(1, (0.25 + st.a * 1.4) * v); ctx.fillStyle = st.c;
        ctx.beginPath(); ctx.arc(st.px, st.py, st.r * (1 + 0.5 * v), 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;
    },

    // while the view pans, the stars lag a little behind by depth and settle back — the galaxy drifts rather than slides
    draw() {
      const v = Graph.view, sw = Graph._sw || (Graph._sw = { x: 0, y: 0, lx: v.x, ly: v.y, ls: v.s });
      const dx = v.x - sw.lx, dy = v.y - sw.ly, zoomed = v.s !== sw.ls;
      sw.lx = v.x; sw.ly = v.y; sw.ls = v.s;
      if (Graph.gs.view !== 'net' || zoomed || Graph.dragNode) { sw.x *= 0.5; sw.y *= 0.5; }
      else { sw.x = (sw.x - dx * 0.4) * 0.9; sw.y = (sw.y - dy * 0.4) * 0.9; }
      const m = Math.hypot(sw.x, sw.y); if (m > 36) { sw.x *= 36 / m; sw.y *= 36 / m; }
      const on = Math.abs(sw.x) + Math.abs(sw.y) > 0.05;
      if (!on) { sw.x = sw.y = 0; return Graph._draw(); }
      const ox = sw.x / v.s, oy = sw.y / v.s;
      for (const n of Graph.nodes) {
        if (n._d == null) { let h = 2166136261; for (const ch of String(n.id)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); n._d = 0.25 + ((h >>> 3) % 1000) / 1333; }
        n._ox = n.x; n._oy = n.y; n.x += ox * n._d; n.y += oy * n._d;
      }
      try { Graph._draw(); } finally { for (const n of Graph.nodes) { n.x = n._ox; n.y = n._oy; } }
      Graph.dirty = true;
    },
    _draw() {
      const c = Graph.el().querySelector('canvas'), ctx = c.getContext('2d');
      const { s, x, y } = Graph.view, dpr = Graph.dpr || 1, gs = Graph.gs;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      const dark = Graph.dark;
      const ink = (a) => dark ? `rgba(255,255,255,${Math.min(1, a + 0.12)})` : `rgba(40,50,72,${a})`;
      if (!Graph.cover && Graph.dark) {
        const W = c.clientWidth, H = c.clientHeight;
        if (!Graph._sky || Graph._sky.w !== W || Graph._sky.h !== H || Graph._sky.dpr !== dpr) Graph._sky = Object.assign(Graph.paintSky(W, H, dpr), { w: W, h: H, dpr });
        Graph.drawSky(ctx, W, H, dpr);
      }
      // time view: row bands + date axis (screen space, so text stays crisp)
      if (Graph.axis && gs.view === 'time') {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const W = c.clientWidth, H = c.clientHeight;
        for (const [i, L] of (Graph.lanes || []).entries()) {
          const top = y + L.top * s, bot = y + L.bottom * s;
          if (bot < 0 || top > H) continue;
          if (i % 2 === 0) { ctx.fillStyle = dark ? 'rgba(255,255,255,.04)' : 'rgba(40,50,72,.025)'; ctx.fillRect(0, top, W, bot - top); }
        }
        const { t0, t1, W: AW, y0, y1 } = Graph.axis;
        const px = (t) => x + ((t - t0) / (t1 - t0) - 0.5) * AW * s;
        const pxYear = AW * s / Math.max(1, y1 - y0);
        ctx.font = '11px -apple-system, "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Yu Gothic UI", sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.lineWidth = 1; ctx.setLineDash([]); ctx.globalAlpha = 1;
        const ticks = [];
        if (pxYear > 900) { for (let yy = y0; yy < y1; yy++) for (let m = 0; m < 12; m++) ticks.push([new Date(yy, m, 1).getTime(), m === 0 ? `${yy}年` : `${m + 1}月`, m === 0]); }
        else if (pxYear > 300) { for (let yy = y0; yy < y1; yy++) for (const m of [0, 3, 6, 9]) ticks.push([new Date(yy, m, 1).getTime(), m === 0 ? `${yy}年` : `${m + 1}月`, m === 0]); }
        else {
          const step = pxYear > 60 ? 1 : pxYear > 25 ? 2 : pxYear > 10 ? 5 : 10;
          for (let yy = Math.ceil(y0 / step) * step; yy <= y1; yy += step) ticks.push([new Date(yy, 0, 1).getTime(), String(yy), true]);
        }
        for (const [t, label, major] of ticks) {
          const sx = px(t);
          if (sx < -40 || sx > W + 40) continue;
          ctx.strokeStyle = major ? ink(0.10) : ink(0.05);
          ctx.beginPath(); ctx.moveTo(sx + 0.5, 58); ctx.lineTo(sx + 0.5, H); ctx.stroke();
          ctx.fillStyle = major ? ink(0.55) : ink(0.35);
          ctx.fillText(label, sx + 4, 60);
        }
        // row labels pinned to the left edge
        ctx.textBaseline = 'middle';
        for (const L of Graph.lanes || []) {
          const my = y + L.mid * s;
          if (my < 76 || my > H - 10) continue;
          ctx.font = '600 12px -apple-system, "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Yu Gothic UI", sans-serif';
          const tw = ctx.measureText(L.label).width;
          ctx.fillStyle = dark ? 'rgba(0,0,0,.25)' : 'rgba(247,249,252,.92)';
          const lx = Graph.sel ? 398 : 14;
          ctx.beginPath(); ctx.roundRect ? ctx.roundRect(lx, my - 11, tw + 40, 22, 11) : ctx.rect(lx, my - 11, tw + 40, 22); ctx.fill();
          ctx.fillStyle = L.color || '#b8b7b4'; ctx.beginPath(); ctx.arc(lx + 11, my, 4, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = ink(0.8); ctx.fillText(L.label, lx + 20, my);
          ctx.font = '11px -apple-system, "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Yu Gothic UI", sans-serif'; ctx.fillStyle = ink(0.4); ctx.fillText(String(L.n), lx + 24 + tw, my);
        }
      }
      ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * x, dpr * y);
      const hot = Graph.sel;   // lines and highlighting follow the clicked song only; hovering just shows the tooltip
      const near = hot ? Graph.adj.get(hot.id) || new Map() : null;
      const q = Graph.q.trim().toLowerCase();
      const match = (n) => q && ((n.name || '').toLowerCase().includes(q) || (n.artists || '').toLowerCase().includes(q));
      const big = Graph.nodes.length > 700;
      if (dark && !Graph.cover && gs.view === 'net') Graph.drawHaze(ctx, s, !!hot);
      // edges, grouped by kind so styles are set once
      const byKind = new Map();
      for (const e of Graph.edges) { if (!byKind.has(e.k)) byKind.set(e.k, []); byKind.get(e.k).push(e); }
      for (const [k, list] of byKind) {
        const st = edgeStyle(k);
        ctx.setLineDash(st.dash.map((d) => d / s));
        for (const e of list) {
          if (!Graph.visible(e.a) || !Graph.visible(e.b)) continue;
          const on = hot && (e.a === hot || e.b === hot);
          if (gs.view === 'time') {
            if (!on && e !== Graph.hoverEdge) continue;   // only the selected song's own lines; a cluster is shown by its lit dots
            ctx.globalAlpha = 0.95; ctx.strokeStyle = st.color; ctx.lineWidth = 1.6 / s;   // each kind in its own colour, as in the web
            const [mx, my] = Graph.arcCtl(e);
            ctx.beginPath(); ctx.moveTo(e.a.x, e.a.y); ctx.quadraticCurveTo(mx, my, e.b.x, e.b.y); ctx.stroke();
            continue;
          }
          if (hot && !on) { ctx.globalAlpha = Graph.only ? 0.1 : 0.035; } else ctx.globalAlpha = on ? 0.95 : dark ? (big ? 0.035 : 0.05) : big ? 0.09 : 0.14;
          if (e === Graph.hoverEdge) ctx.globalAlpha = 1;
          if (!dark && !on && e !== Graph.hoverEdge) ctx.globalAlpha *= 0.9;
          const fil = dark && !on && e !== Graph.hoverEdge && !Graph.cover;
          ctx.strokeStyle = on || e === Graph.hoverEdge ? st.color : fil ? 'rgb(255,150,160)' : dark ? 'rgb(170,185,230)' : 'rgb(70,82,110)';
          ctx.lineWidth = (fil ? 0.6 : (on || e === Graph.hoverEdge ? 1.6 : 0.9) * (0.7 + (e.sc || 1) * 0.3)) / s;
          if (fil) ctx.globalCompositeOperation = 'screen';
          ctx.beginPath(); ctx.moveTo(e.a.x, e.a.y); ctx.lineTo(e.b.x, e.b.y); ctx.stroke();
          if (fil) ctx.globalCompositeOperation = 'source-over';
        }
      }
      ctx.setLineDash([]);
      if (Graph.link && Graph.hover && Graph.hover !== Graph.link) {
        ctx.globalAlpha = 1; ctx.setLineDash([4 / s, 4 / s]); ctx.strokeStyle = '#fc3d49'; ctx.lineWidth = 1.5 / s;
        ctx.beginPath(); ctx.moveTo(Graph.link.x, Graph.link.y); ctx.lineTo(Graph.hover.x, Graph.hover.y); ctx.stroke(); ctx.setLineDash([]);
      }
      // nodes
      Covers.dropGraph();
      const vw = c.clientWidth, vh = c.clientHeight;
      const onScreen = (n, R) => { const px = n.x * s + x, py = n.y * s + y, m = R * s; return px > -m && py > -m && px < vw + m && py < vh + m; };
      for (const n of Graph.nodes) {
        if (!Graph.visible(n)) continue;
        const dim = (hot && n !== hot && !near.has(n.id)) || (q && !match(n));
        const r = Graph.radius(n);
        ctx.globalAlpha = dim ? (Graph.only ? 0.6 : gs.view === 'time' ? 0.28 : dark ? 0.08 : 0.12) : 1;
        if (n.type !== 'song') {
          const col = ATTR_COLOR[n.type];
          ctx.font = `600 ${Math.max(11, r * 0.8)}px -apple-system, "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Yu Gothic UI", sans-serif`;
          const tw = Math.min(160, ctx.measureText(n.name).width) + r;
          const h = r * 1.5;
          ctx.fillStyle = '#fff'; ctx.strokeStyle = col; ctx.lineWidth = 1.5 / s;
          ctx.beginPath(); ctx.roundRect ? ctx.roundRect(n.x - tw / 2, n.y - h / 2, tw, h, h / 2) : ctx.rect(n.x - tw / 2, n.y - h / 2, tw, h); ctx.fill(); ctx.stroke();
          ctx.fillStyle = col; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(n.name.length > 12 ? n.name.slice(0, 11) + '…' : n.name, n.x, n.y + 0.5);
          continue;
        }
        const lit = n === hot || (near && near.has(n.id));
        const R = lit && hot ? Math.max(r, 9 / s) : Math.max(r, 3 / s);   // never smaller than 3px on screen; highlighted songs grow
        const im = (R * s >= 13 || (lit && hot && R * s >= 7)) && onScreen(n, R) ? Graph.img(n, lit && hot ? 1 : 0, R * s * 2 * dpr, Math.hypot(n.x * s + x - vw / 2, n.y * s + y - vh / 2)) : null;   // only what can be seen is fetched
        if (im) {
          ctx.save(); ctx.beginPath(); ctx.arc(n.x, n.y, R, 0, Math.PI * 2); ctx.clip();
          ctx.drawImage(im, n.x - R, n.y - R, R * 2, R * 2); ctx.restore();
          ctx.strokeStyle = n.color; ctx.lineWidth = Math.max(1.5 / s, R * 0.12);
          ctx.beginPath(); ctx.arc(n.x, n.y, R, 0, Math.PI * 2); ctx.stroke();
        } else {
          const a0 = ctx.globalAlpha;
          if (dark) {
            // night: like a real star — a white-hot core inside a halo of its group's colour. Every star gets its own
            // halo size and brightness (fixed per song), so the field doesn't look stamped out of one mould.
            if (n._j == null) { let h = 2166136261; for (const ch of String(n.id)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); n._j = ((h >>> 0) % 1000) / 1000; n._k = ((h >>> 10) % 1000) / 1000; }
            // Light adds up (like a real star cluster): where songs crowd together the sky brightens.
            const lum = (n.deg ? 0.5 : 0.28) * (0.6 + 0.8 * n._k);
            const G = R * (1.6 + 3.2 * n._j * n._j);   // most halos small, a few wide
            ctx.globalCompositeOperation = 'screen';   // softer than adding: crowded spots brighten, but gently
            ctx.globalAlpha = a0 * lum * (0.08 + 0.05 * (1 - n._j));
            ctx.drawImage(glow(n.color), n.x - G, n.y - G, G * 2, G * 2);
            const C = R * 1.05;   // a tinted body, soft-edged
            ctx.globalAlpha = a0 * Math.min(1, lum * 0.4);
            ctx.drawImage(glow(n.color), n.x - C, n.y - C, C * 2, C * 2);
            const W2 = R * 0.7;   // white light around the core
            ctx.globalAlpha = a0 * Math.min(1, lum * 0.45);
            ctx.drawImage(glow('#ffffff'), n.x - W2, n.y - W2, W2 * 2, W2 * 2);
            ctx.globalCompositeOperation = 'source-over';
            ctx.globalAlpha = a0 * Math.min(1, 0.3 + lum * 0.9); ctx.fillStyle = '#fffdf8';
            ctx.beginPath(); ctx.arc(n.x, n.y, R * (0.2 + 0.14 * n._k), 0, Math.PI * 2); ctx.fill();
          } else {
            // day: a coloured bead with a soft white halo
            const col = n.colorDay || n.color, G = R * 2.4;
            ctx.globalAlpha = a0 * (n.deg ? 0.95 : 0.5);
            ctx.drawImage(glow('#ffffff'), n.x - G, n.y - G, G * 2, G * 2);
            ctx.globalAlpha = a0 * (n.deg ? 1 : 0.55);
            ctx.fillStyle = col;
            ctx.beginPath(); ctx.arc(n.x, n.y, R * 0.7, 0, Math.PI * 2); ctx.fill();
          }
        }
        if (n === Graph.sel || n === Graph.link || match(n)) {
          ctx.strokeStyle = n === Graph.link ? '#fc3d49' : dark ? '#fff' : '#283248'; ctx.lineWidth = 2 / s;
          ctx.beginPath(); ctx.arc(n.x, n.y, R + 4 / s, 0, Math.PI * 2); ctx.stroke();
        }
      }
      Covers.wait[0].sort((a, b) => a.far - b.far);   // from the middle outwards
      // the song under the cursor: a ring around it (its lines only appear after a click)
      const hv = Graph.hover;
      if (hv && hv.type === 'song' && Graph.visible(hv) && hv !== hot) {
        const lit = hot && near && near.has(hv.id);
        const R = (lit ? Math.max(Graph.radius(hv), 9 / s) : Math.max(Graph.radius(hv), 3 / s)) + 2.5 / s;
        ctx.globalAlpha = 1; ctx.strokeStyle = dark ? 'rgba(255,255,255,.9)' : 'rgba(40,50,72,.7)'; ctx.lineWidth = 1.6 / s;
        ctx.beginPath(); ctx.arc(hv.x, hv.y, R, 0, Math.PI * 2); ctx.stroke();
      }
      // labels
      ctx.globalAlpha = 1; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.font = `${12 / Math.max(s, 0.6)}px -apple-system, "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Yu Gothic UI", sans-serif`;
      const always = false;
      if (!Graph._topDeg || Graph._topDegFor !== Graph.nodes) {
        Graph._topDegFor = Graph.nodes;
        Graph._topDeg = new Set(Graph.nodes.filter((n) => n.type === 'song').sort((a, b) => b.deg - a.deg).slice(0, 8).map((n) => n.id));
      }
      for (const n of Graph.nodes) {
        if (n.type !== 'song' || !Graph.visible(n)) continue;
        const show = always || n === hot || (near && near.has(n.id)) || match(n) || (Graph.only && Graph.only.size < 60) ||
                     (gs.view === 'time' ? s > 1.6 : Graph.radius(n) * s >= 13);   // names only once the dots are big enough to show covers
        if (!show) continue;
        const dim = (hot && n !== hot && !near.has(n.id)) || (q && !match(n));
        if (dim && hot && !Graph.only) continue;
        ctx.fillStyle = dim ? ink(0.2) : n === hot ? (dark ? '#fff' : '#283248') : ink(0.78);
        const label = n.name.length > 18 ? n.name.slice(0, 17) + '…' : n.name;
        const lit = hot && (n === hot || (near && near.has(n.id)));
        ctx.fillText(label, n.x, n.y + (lit ? Math.max(Graph.radius(n), 9 / s) : Graph.radius(n)) + 3 / s);
      }
      Graph.twinkle();
    },

    at(ev) {
      const c = Graph.el().querySelector('canvas'), rect = c.getBoundingClientRect();
      const { s, x, y } = Graph.view;
      const gx = (ev.clientX - rect.left - x) / s, gy = (ev.clientY - rect.top - y) / s;
      // circles win over lines; with a song selected, its highlighted (bigger) neighbours win over the faded rest
      const sel = Graph.sel, near = sel ? Graph.adj.get(sel.id) || new Map() : null;
      let best = null, bd = Infinity, bestLit = false;
      for (const n of Graph.nodes) {
        if (!Graph.visible(n)) continue;
        const lit = !!sel && (n === sel || near.has(n.id));
        // the hit area follows the dot as drawn, plus a few pixels — not a wide ring around tiny stars
        const base = lit && n.type === 'song' ? Math.max(Graph.radius(n), 9 / s) : Math.max(Graph.radius(n), 3 / s);
        const d = Math.hypot(n.x - gx, n.y - gy), r = n.type === 'song' ? base + 3 / s : base * 1.6 + 6 / s;
        if (d >= r) continue;
        if ((lit && !bestLit) || (lit === bestLit && d < bd)) { best = n; bd = d; bestLit = lit; }
      }
      return { node: best, lit: bestLit, gx, gy };
    },
    // the timeline draws lines as arcs over the top; hovering follows the arc, not the chord
    arcCtl(e) { return [(e.a.x + e.b.x) / 2, Math.min(e.a.y, e.b.y) - Math.min(260, Math.abs(e.a.x - e.b.x) * 0.25 + 20)]; },
    segDist(ax, ay, bx, by, px, py) {
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L));
      return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    },
    arcDist(e, px, py) {
      const [cx, cy] = Graph.arcCtl(e), N = 32;
      let d = Infinity, x0 = e.a.x, y0 = e.a.y;
      for (let i = 1; i <= N; i++) {
        const t = i / N, u = 1 - t;
        const x = u * u * e.a.x + 2 * u * t * cx + t * t * e.b.x, y = u * u * e.a.y + 2 * u * t * cy + t * t * e.b.y;
        d = Math.min(d, Graph.segDist(x0, y0, x, y, px, py)); x0 = x; y0 = y;
      }
      return d;
    },
    // lines only answer once a song is selected, and only the selected song's own lines
    edgeAt(gx, gy) {
      const sel = Graph.sel;
      if (!sel) return null;
      const tol = 6 / Graph.view.s;
      let best = null, bd = tol;
      for (const e of Graph.edges) {
        if (e.a !== sel && e.b !== sel) continue;
        if (e.k.startsWith('attr:') || !Graph.visible(e.a) || !Graph.visible(e.b)) continue;
        const d = Graph.gs.view === 'time' ? Graph.arcDist(e, gx, gy) : Graph.segDist(e.a.x, e.a.y, e.b.x, e.b.y, gx, gy);
        if (d < bd) { bd = d; best = e; }
      }
      return best;
    },

    bind(g) {
      const c = g.querySelector('canvas'), tip = g.querySelector('.gtip');
      let down = null;
      c.addEventListener('mousedown', (ev) => {
        const hit = Graph.at(ev);
        let node = hit.node;
        const onLine = (!node || (Graph.sel && !hit.lit)) && Graph.edgeAt(hit.gx, hit.gy);
        if (onLine) node = null;
        Graph.glide(0, 0);   // grabbing stops a glide
        down = { x: ev.clientX, y: ev.clientY, node, line: !!onLine, vx: Graph.view.x, vy: Graph.view.y, moved: false };
        if (node && Graph.gs.view === 'net') { Graph.dragNode = node; Graph.alpha = Math.max(Graph.alpha, 0.25); Graph.loop(); }
        clearTimeout(Graph._fitT);
        c.classList.add('drag');
      });
      window.addEventListener('mousemove', Graph._mm = (ev) => {
        if (!g.classList.contains('open')) return;
        if (down) {
          const dx = ev.clientX - down.x, dy = ev.clientY - down.y;
          if (Math.abs(dx) + Math.abs(dy) > 3) down.moved = true;
          if (down.node && Graph.dragNode) { const { gx, gy } = Graph.at(ev); down.node.x = gx; down.node.y = gy; }
          else {
            Graph.view.x = down.vx + dx; Graph.view.y = down.vy + dy;
            const t = performance.now(); (down.trail || (down.trail = [])).push([t, ev.clientX, ev.clientY]);
            while (down.trail.length > 2 && t - down.trail[0][0] > 90) down.trail.shift();
          }
          Graph.redraw();
          return;
        }
        if (!ev.composedPath().includes(c)) { tip.style.display = 'none'; return; }
        const hit = Graph.at(ev);
        let node = hit.node, edge = null;
        const { gx, gy } = hit;
        // with a song selected, its lines come before the faded dots they pass over (highlighted dots still win)
        if (!node || (Graph.sel && !hit.lit)) { edge = Graph.edgeAt(gx, gy); if (edge) node = null; }
        if (node !== Graph.hover || edge !== Graph.hoverEdge) {
          Graph.hover = node; Graph.hoverEdge = edge;
          c.classList.toggle('hover', !!node);
          Graph.redraw();
        }
        const rect = c.getBoundingClientRect();
        if (edge) {
          const st = edgeStyle(edge.k);
          tip.innerHTML = `<span class="k" style="background:${st.color}"></span><b>${esc(st.label)}</b>${edge.k === 'feel' && edge.sc != null ? ` · 相似度 ${Math.round(edge.sc * 100)}%` : edge.k === 'similar' && edge.sc != null ? ` · 网易云推荐第 ${Math.round((1 - edge.sc) * 25) + 1} 位` : ''}<br>${esc(edge.a.name)} — ${esc(edge.b.name)}${edge.info && edge.k !== 'similar' ? `<br><span style="opacity:.75">${esc(String(edge.info).replace(/^[^：]*：/, ''))}</span>` : ''}`;
          tip.style.display = 'block'; tip.style.left = (ev.clientX - rect.left + 14) + 'px'; tip.style.top = (ev.clientY - rect.top + 14) + 'px';
        } else if (node && node.type === 'song') {
          const t = Graph.gs.view === 'time' ? node.t : node.release;
          tip.innerHTML = `<b>${esc(node.name)}</b><br><span style="opacity:.75">${esc(node.artists || '')}${t ? ' · ' + fmtDay(t) : ''}</span>`;
          tip.style.display = 'block'; tip.style.left = (ev.clientX - rect.left + 14) + 'px'; tip.style.top = (ev.clientY - rect.top + 14) + 'px';
        } else tip.style.display = 'none';
      });
      window.addEventListener('mouseup', Graph._mu = (ev) => {
        if (!down) return;
        const d = down; down = null;
        Graph.dragNode = null;
        c.classList.remove('drag');
        // let go while moving: the view glides on and slows down, instead of stopping dead
        if (d.moved && !d.node && d.trail && d.trail.length > 1) {
          const a = d.trail[0], b = d.trail[d.trail.length - 1], dt = Math.max(16, b[0] - a[0]);
          if (performance.now() - b[0] < 120) Graph.glide((b[1] - a[1]) / dt, (b[2] - a[2]) / dt);
        }
        if (!d.moved && ev.composedPath().includes(c) && !d.line) Graph.click(d.node, ev);   // a click on a line keeps the selection
      });
      c.addEventListener('dblclick', (ev) => {
        const { node } = Graph.at(ev);
        if (node && node.type === 'song') { play(node.id); }
      });
      c.addEventListener('wheel', (ev) => {
        ev.preventDefault();
        Graph.glide(0, 0);
        const rect = c.getBoundingClientRect();
        const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
        clearTimeout(Graph._fitT);
        // scrolling zooms around the pointer, whatever the device: a mouse with smooth scrolling can't be told from a
        // trackpad. Dragging moves the picture; so does Shift + scrolling.
        const unit = ev.deltaMode === 1 ? 32 : ev.deltaMode === 2 ? 300 : 1, dx = ev.deltaX * unit, dy = ev.deltaY * unit;
        if (ev.shiftKey && !ev.ctrlKey) { Graph.smoothPan(-dx, -dy); return; }
        // a pinch arrives as ctrl + wheel, in much smaller steps
        Graph.smoothZoom(ev.ctrlKey ? -dy * 0.01 : -Math.max(-150, Math.min(150, dy)) * 0.0025, mx, my);
      }, { passive: false });
      window.addEventListener('resize', Graph._rs = () => {
        if (!g.classList.contains('open')) return;
        Graph.resize(); Graph.redraw(); Graph.positionCard();
        // keep the selected song in view once the window settles
        clearTimeout(Graph._rsT);
        Graph._rsT = setTimeout(() => { if (Graph.sel && Graph.sel.type === 'song') Graph.flyTo(Graph.sel, Graph.view.s); }, 250);
      });
      g.addEventListener('click', async (ev) => {
        const wb = ev.target.closest('[data-gwin]');
        if (wb) {   // our copy of the window buttons: press the real ones underneath
          const real = document.querySelectorAll('[class*=MacWindowControlContainer] .icon-container')[Number(wb.dataset.gwin)];
          if (real) for (const t of ['mousedown', 'mouseup', 'click']) real.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
          return;
        }
        const gs = Graph.gs;
        if (!ev.target.closest('.gsearch')) g.querySelector('.gres').style.display = 'none';
        const gcrm = ev.target.closest('[data-gcrm]'), gcond = ev.target.closest('[data-gcond]'), glink = ev.target.closest('[data-glink]');
        if (glink) { Graph._linkGo(glink.dataset.glink); return; }
        if (ev.target.closest('[data-gmatch]')) { const st = Filter.get('graph'); st.match = st.match === 'any' ? 'all' : 'any'; await Filter.apply('graph'); return; }
        if (gcrm) { const st = Filter.get('graph'); st.conds.splice(Number(gcrm.dataset.gcrm), 1); Pop.close(); await Filter.apply('graph'); return; }
        if (gcond) { const c = Filter.get('graph').conds[Number(gcond.dataset.gcond)]; Graph.closeDD(); Pop.open('cond', gcond, { graph: true, field: c.field, cond: c, back: true }); return; }
        const dd = ev.target.closest('[data-gdd]');
        if (dd) { Graph.openDD(dd.dataset.gdd); return; }
        // clicks outside a menu close it — except its own button, which toggles it below
        if (!ev.target.closest('.gddm') && !(Graph._dd === 'timeax' && ev.target.closest('[data-gact=view][data-v=time]'))) Graph.closeDD();
        const chip = ev.target.closest('[data-gchip]');
        const res = ev.target.closest('[data-gres]'), gp = ev.target.closest('[data-gpick]'), mi = ev.target.closest('[data-gpl]');
        if (!ev.target.closest('.gmenu') && !ev.target.closest('[data-gact=add-set]') && !ev.target.closest('[data-gact=newpl-set]')) Graph.closeMenu();
        if (res) { Graph.pick(Graph.byId.get(res.dataset.gres)); return; }
        if (gp) { Graph.pick(Graph.byId.get(gp.dataset.gpick)); return; }
        if (mi) { await Graph.addSetTo(mi.dataset.gpl); return; }
        if (chip) {
          const ent = Graph.chipKinds().find((x) => x[0] === chip.dataset.gchip);
          if (!ent) return;
          const turnOn = !ent[2].some((k) => Graph.kindOn(k));
          for (const k of ent[2]) gs.kinds[k] = turnOn;
          Graph.save(); await Graph.reloadKeepSel(); return;
        }
        const b = ev.target.closest('[data-gact]');
        if (!b) return;
        const a = b.dataset.gact;
        const cardId = g.querySelector('.gcard').dataset.id;
        if (a === 'view' && b.dataset.v === 'time' && gs.view === 'time') { Graph.openDD('timeax'); return; }
        if (a === 'view' || a === 'time') {
          if (a === 'time') Graph.closeDD();
          if (gs[a] === b.dataset.v) return;
          gs[a] = b.dataset.v; Graph.save();
          // switch views behind a short fade, keeping the old picture still until the new one is laid out
          const cv = g.querySelector('canvas');
          const wasTwo = Graph.relMode === 'two';
          if (a === 'view') { Graph.only = null; Graph.alpha = 0; cv.style.transition = 'opacity .16s'; cv.style.opacity = '0'; }
          await Graph.reloadKeepSel(true);
          if (a === 'view' && wasTwo && Graph.sel) { Graph.relMode = 'two'; Graph.setOnly(Graph.sel); }   // 整个团块 carries over to the other view
          if (a === 'view') { cv.style.transition = 'opacity .28s'; cv.style.opacity = '1'; }
          return;
        }
        if (a === 'iso-toggle') {
          gs[gs.view === 'time' ? 'isoTime' : 'isoNet'] = !Graph.showIso(); Graph.save();
          await Graph.reloadKeepSel(true); return;
        }
        if (a === 'size') {
          Graph.closeDD();
          gs.size = b.dataset.v; Graph.save(); Graph.renderChips();
          if (gs.view === 'time') { Graph.layoutTimeline(); Graph.redraw(); } else { Graph.alpha = Math.max(Graph.alpha, 0.3); Graph.loop(); }
          return;
        }
        if (a === 'iso') {
          gs[gs.view === 'time' ? 'isoTime' : 'isoNet'] = b.dataset.v === 'show'; Graph.save();
          await Graph.reloadKeepSel(true); return;
        }
        if (a === 'panel') {
          gs.panel = gs.panel === false; Graph.save();
          const box = Graph.el().querySelector('.gpanel');
          box.classList.toggle('gone', gs.panel === false); Graph.el().classList.toggle('pfold', gs.panel === false);
          Graph.positionCard(); setTimeout(() => Graph.positionCard(), 430); return;   // again once the panel has slid
        }
        if (a === 'relmode') {
          const n = Graph.sel; if (!n) return;
          Graph.relMode = b.dataset.v;
          if (Graph.relMode === 'two') Graph.setOnly(n);
          else {
            // back to 直接相关: frame the song and its direct neighbours, as 整个团块 frames the cluster
            Graph.only = null; Graph.showCard(n); Graph.redraw();
            const near = [n, ...Graph.related(n).map((r) => r.node)];
            if (near.length > 1) Graph.fit(true, near); else Graph.flyTo(n, Math.max(Graph.view.s, gs.view === 'time' ? 1.2 : 1.1));
          }
          return;
        }
        if (a === 'color') { gs.color = b.dataset.v; Graph.save(); Graph.applyColors(); Graph.renderChips(); Graph.redraw(); return; }
        if (a === 'gfilter-add') { Graph.closeDD(); if (Pop.cur && Pop.cur.graph) { Pop.close(); return; } Pop.open('filters', b, { graph: true }); return; }
        if (a === 'play-set') { await Graph.playSet('replace'); return; }
        if (a === 'queue-set') { await Graph.playSet('append'); return; }
        if (a === 'add-set') { await Graph.openMenu(b, 'add'); return; }
        if (a === 'newpl-set') { await Graph.openMenu(b, 'new'); return; }
        if (a === 'new-pl') { await Graph.addSetTo(null); return; }
        if (a === 'zin') { Graph.zoomBy(1.4); return; }
        if (a === 'zout') { Graph.zoomBy(1 / 1.4); return; }
        if (a === 'fit') { Graph.fit(true); return; }
        if (a === 'play') { await play(cardId); toast(`正在播放「${(Graph.byId.get(cardId) || {}).name || ''}」`); return; }
        if (a === 'locate') { Graph.close(); Drawer.close(); await jump(cardId); return; }
        if (a === 'detail') {
          if (Graph.compact()) return;
          const d = Drawer.el();
          if (d && d.classList.contains('open') && Drawer.song && String(Drawer.song.id) === String(cardId)) Drawer.close();
          else await Drawer.open(cardId, null);
          return;
        }
        if (a === 'only') { const n = Graph.byId.get(cardId); Graph.setOnly(Graph.only ? null : n); return; }
        if (a === 'uncard') { Drawer.close(); Graph.select(null); return; }
        if (a === 'attr-filter') {
          const pl = NCM.currentPlaylist(); const n = Graph.byId.get(cardId);
          if (!pl) { toast('请先打开一个歌单'); return; }
          Graph.close();
          await Filter.addCond(pl.id, { field: n.type, values: [n.type === 'tag' ? String((await rpc('list_tags')).find((t) => t.name === n.name).id) : n.name], labels: [n.name] });
          return;
        }
        if (a === 'scope') {
          const sc = gs.scopes || (gs.scopes = {});
          sc[b.dataset.v] = !sc[b.dataset.v];
          if (!Object.values(sc).some(Boolean)) sc[b.dataset.v] = true;   // at least one
          Graph.only = null; Graph.save(); Graph.renderChips(); await Graph.reloadKeepSel(true); return;
        }
        if (a === 'close') Graph.close();
      });
      g.addEventListener('input', (ev) => {
        if (ev.target.dataset.gin === 'min') {
          Graph.gs.minScore = Number(ev.target.value);
          const h = Graph.el().querySelector('[data-gpct]'); if (h) h.textContent = Math.round(Graph.gs.minScore * 100) + '%';
          ev.target.style.setProperty('--p', (Graph.gs.minScore / 0.95 * 100) + '%');
          return;
        }
        if (ev.target.dataset.gin !== 'q') return;
        Graph.q = ev.target.value;
        Graph.renderResults();
        Graph.redraw();
      });
      // the similarity slider reloads once it is let go
      g.addEventListener('change', (ev) => { if (ev.target.dataset.gin === 'min') { Graph.save(); Graph.reloadKeepSel(); } });
      g.addEventListener('keydown', (ev) => {
        if (ev.target.dataset.gin === 'plname' && ev.key === 'Enter' && !ev.isComposing) { Graph.addSetTo(null); return; }
        if (ev.target.dataset.gin !== 'q') return;
        const box = g.querySelector('.gres'), rows = [...box.querySelectorAll('.r')];
        let i = rows.findIndex((r) => r.classList.contains('sel'));
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
          ev.preventDefault();
          if (!rows.length) return;
          i = ev.key === 'ArrowDown' ? (i + 1) % rows.length : (i - 1 + rows.length) % rows.length;
          rows.forEach((r, k) => r.classList.toggle('sel', k === i));
        } else if (ev.key === 'Enter') {
          const r = rows[Math.max(0, i)];
          if (r) Graph.pick(Graph.byId.get(r.dataset.gres));
        } else if (ev.key === 'Escape') {
          ev.stopPropagation(); ev.target.value = ''; Graph.q = ''; box.style.display = 'none'; Graph.redraw();
        }
      });
      // Esc works even when focus isn't inside the overlay (e.g. right after clicking the canvas)
      window.addEventListener('keydown', Graph._kd = (ev) => {
        if (ev.key !== 'Escape' || !g.classList.contains('open')) return;
        if (ev.composedPath().some((x) => x && x.id === 'musicnotion-overlay')) return;
        if (Drawer.onKey(ev)) { ev.preventDefault(); ev.stopPropagation(); }
      }, true);
      cleanups.push(() => window.removeEventListener('keydown', Graph._kd, true));
      cleanups.push(() => { window.removeEventListener('mousemove', Graph._mm); window.removeEventListener('mouseup', Graph._mu); window.removeEventListener('resize', Graph._rs); });
    },

    async click(node, ev) {
      const tip = Graph.el().querySelector('.gsel');
      if (!node) { Graph.select(null); return; }
      if (ev.shiftKey && node.type === 'song') {
        if (!Graph.link) {
          Graph.link = node;
          tip.textContent = `已选「${node.name}」，按住 ⇧ 再点另一首歌建立关联`;
          tip.style.display = 'block';
        } else if (Graph.link !== node) {
          const a = Graph.link;
          Graph.link = null; tip.style.display = 'none';
          await Graph.linkWith(a, node);
        }
        Graph.redraw();
        return;
      }
      Graph.select(node);
      if (node.type === 'song') Graph.focusSel(node, Math.max(Graph.view.s, Graph.gs.view === 'time' ? 1.2 : 1.1));
    },

    showCard(node) {
      Graph.el().classList.toggle('hassel', !!(node && node.type === 'song'));
      setTimeout(() => Graph.positionCard(), 0);
      Graph.renderPanel();
      const card = Graph.el().querySelector('.gcard');
      if (!node) { card.style.display = 'none'; card.dataset.id = ''; return; }
      card.dataset.id = node.id;
      if (node.type !== 'song') {
        card.innerHTML = `<div class="info"><div class="nm" style="color:${ATTR_COLOR[node.type]}">${ATTR_LABEL[node.type]}：${esc(node.name)}</div><div class="ar">图中有 ${node.count} 首</div></div>
          <div class="acts"><button class="btn primary" data-gact="attr-filter">在当前歌单筛选</button><button class="btn" data-gact="uncard" title="关闭">✕</button></div>`;
      } else {
        card.innerHTML = `${node.cover ? Covers.html(node.cover, Covers.L) : '<span class="ph"></span>'}
          <div class="info"><div class="nm">${esc(node.name)}</div><div class="ar">${esc(node.artists || '')}</div></div>
          <div class="acts"><button class="btn primary" data-gact="play">▶ 播放</button><button class="btn" data-gact="locate">定位</button>
            <button class="btn" data-gact="detail">详情</button>
            <button class="btn" data-gact="uncard" title="关闭">✕</button></div>`;
      }
      card.style.display = 'flex';
    },

    // ⇧-click two songs: link them through one of the user's own relation properties
    async linkWith(a, b) {
      const props = Props.list.filter((p) => p.type === 'relation');
      if (!props.length) { toast('先在「列」中新建一个「关联」属性，再按 ⇧ 连线'); return; }
      const go = async (p) => {
        Graph.closeMenu();
        try {
          await rpc('add_prop_link', { prop_id: p.id, a: a.id, b: b.id });
          toast(`已在「${p.name}」里关联「${a.name}」和「${b.name}」`);
          Graph.gs.kinds['prop:' + p.id] = true;
          await Graph.reloadKeepSel();
          Cols.refresh([a.id, b.id]);
        } catch (e) { toast(e.message); }
      };
      if (props.length === 1) return go(props[0]);
      Graph.closeMenu();
      const g = Graph.el(), m = document.createElement('div');
      m.className = 'gmenu';
      m.innerHTML = `<div class="sec">把「${esc(a.name)}」和「${esc(b.name)}」关联到</div>` + props.map((p) => `<div class="it" data-glink="${p.id}"><span class="nm">${esc(p.name)}</span></div>`).join('');
      g.appendChild(m);
      m.style.left = '50%'; m.style.top = '70px'; m.style.transform = 'translateX(-50%)';
      Graph._linkGo = (id) => go(props.find((p) => String(p.id) === String(id)));
    },

    // ---- the selected song and everything related to it: play now, or put into a playlist
    setIds() {
      const n = Graph.sel;
      if (!n) return [];
      const direct = Graph.related(n), list = Graph.relMode === 'two' ? Graph.twoStep(n, direct) : direct;
      return [String(n.id)].concat(list.map((r) => String(r.node.id)));
    },
    // replace: the client's own “播放全部” on the master playlist narrowed to these songs (selected song first)
    // append:  the client's own “⋯ → 添加全部至播放列表” on the same narrowed list
    async playSet(mode = 'replace') {
      const n = Graph.sel, ids = Graph.setIds();
      if (!n || ids.length < 2) return;
      if (mode === 'append') return Graph.appendToQueue(n, ids);
      const mid = String(Sync.masterId || await rpc('get_meta', { key: 'master_id' }) || '');
      if (!mid) { toast('全部歌曲尚未建立，请等待同步完成'); return; }
      const h = NCM.history(), cur = NCM.currentPlaylist();
      if (!cur || cur.id !== mid) {
        if (!h) { toast('无法跳转页面'); return; }
        h.push('/playlist/' + mid);
        const ok = await waitFor(() => { const c = NCM.currentPlaylist(); return c && c.id === mid && document.querySelector('div.tr[data-index]') ? c : null; }, 10000);
        if (!ok) { toast('打开全部歌曲超时'); return; }
      }
      const label = `「${n.name}」${Graph.relMode === 'two' ? '所在团块的' : '和相关的'} ${ids.length} 首歌`;
      const prev = Filter.state[mid];
      Filter.state[mid] = { conds: [{ field: 'ids', op: 'in', values: ids, labels: [label] }], sort: null };
      try { await Graph._playSet(mode, n, ids, mid, label); } finally {
        // the narrowed list was only a means to hand the songs to NetEase: put the master list back
        await sleep(1200);
        Filter.state[mid] = prev || { conds: [], sort: null };
        if (Filter.active(mid)) await Filter.apply(mid); else { Filter.restore(mid); Bar.render(); }
      }
    },
    async _playSet(mode, n, ids, mid, label) {
      await Filter.apply(mid);
      // put the selected song first
      const list = (Filter.applied[mid] || []).slice(), k = list.findIndex((t) => String(t.id) === String(n.id));
      if (k > 0) { list.unshift(list.splice(k, 1)[0]); Filter.applied[mid] = list; NCM.setTrackIds(mid, list); }
      Bar.render();
      await sleep(600);   // let the page pick up the narrowed list
      const before = Graph.queueLen();
      const playAll = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '播放全部');
      if (mode === 'replace') {
        if (playAll) playAll.click(); else await play(String(n.id), mid);
        await sleep(900);
        const after = Graph.queueLen();
        toast(after === ids.length || after == null ? `正在播放：${label}` : `已开始播放（播放列表现在有 ${after} 首）`);
        return;
      }
      const more = playAll && playAll.parentElement && [...playAll.parentElement.children].find((b) => b.querySelector('[aria-label=xpoint]'));
      if (!more) { toast('未找到「添加全部至播放列表」'); return; }
      // NetEase's own ⋯ menu does the adding; keep it invisible and put it away afterwards
      const hide = document.createElement('style');
      hide.textContent = '#dawn-mock-meau, [id*=mock-me] { opacity: 0 !important; }';
      document.head.appendChild(hide);
      try {
        more.click();
        const item = await waitFor(() => [...document.querySelectorAll('#dawn-mock-meau li, [id*=mock-me] li')].find((e) => (e.textContent || '').trim() === '添加全部至播放列表'), 3000, 100);
        if (!item) { toast('菜单未出现，请在右上角 ⋯ 中手动添加'); return; }
        item.click();
        await sleep(300);
        const open = () => document.querySelector('#dawn-mock-meau, [id*=mock-me]');
        if (open()) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
          document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await sleep(200);
          const left = open(); if (left && left.querySelector('li')) left.style.display = 'none';
        }
      } finally { setTimeout(() => hide.remove(), 400); }
      await sleep(600);
      const after = Graph.queueLen();
      toast(after != null && before != null && after > before ? `已加入播放列表 ${after - before} 首（共 ${after} 首）` : `已把${label}加入播放列表`);
    },
    // 加入播放列表: hand the songs straight to NetEase's own "add to play list" action — no page switch, no menu
    async appendToQueue(n, ids) {
      const label = `「${n.name}」${Graph.relMode === 'two' ? '所在团块的' : '和相关的'} ${ids.length} 首歌`;
      try {
        const order = [String(n.id), ...ids.map(String).filter((x) => x !== String(n.id))];
        const songs = await songDetails(order);
        if (!songs.length) { toast('未能获取歌曲信息，请稍后再试'); return; }
        const before = Graph.queueLen();
        await listAction('addToPlayList', songs, null);
        await sleep(700);
        const after = Graph.queueLen();
        const added = after != null && before != null ? after - before : null, dup = added != null && added >= 0 ? songs.length - added : 0;
        toast(`已把${label}加入播放列表` + (dup > 0 && added > 0 ? `（其中 ${dup} 首已在列表中）` : added === 0 ? '（均已在列表中）' : ''));
      } catch (e) { toast('添加失败：' + e.message); }
    },
    queueLen() {
      try { const st = NCM.store().getState(); return ((st.playingList || {}).curPlayingList || []).length; } catch (e) { return null; }
    },
    closeMenu() { const m = Graph.el() && Graph.el().querySelector('.gmenu'); if (m) m.remove(); },
    async openMenu(btn, mode = 'add') {
      const was = Graph.el() && Graph.el().querySelector('.gmenu');
      if (was && was.dataset.mode === mode) { Graph.closeMenu(); return; }   // second click on the same button closes it
      Graph.closeMenu();
      const g = Graph.el(), n = Graph.sel;
      let pls = [];
      try { pls = (await rpc('get_playlists')).filter((p) => p.own && !p.is_master && Number(p.special) !== 5); } catch (e) { toast(e.message); return; }
      const m = document.createElement('div');
      m.className = 'gmenu'; m.dataset.mode = mode;
      m.innerHTML = mode === 'new'
        ? `<div class="sec" style="margin-top:2px">以这 ${Graph.setIds().length} 首新建隐私歌单</div><div class="new"><input type="text" data-gin="plname" value="${esc(`「${n.name}」${Graph.relMode === 'two' ? '的团块' : '的关联'}`)}"><button class="pbtn primary" data-gact="new-pl">新建</button></div>`
        : `<div class="sec" style="margin-top:2px">将这 ${Graph.setIds().length} 首加入</div>
        ${pls.map((p) => `<div class="it" data-gpl="${esc(String(p.id))}"><span class="nm">${esc((p.name || '').replace(/\+/g, ' '))}</span><span class="c">${p.track_count ?? ''}</span></div>`).join('') || '<div class="it" style="opacity:.5">没有自己的歌单</div>'}`;
      g.appendChild(m);
      const r = btn.getBoundingClientRect(), gr = g.getBoundingClientRect();
      m.style.left = (r.left - gr.left) + 'px';
      m.style.bottom = (gr.bottom - r.top + 8) + 'px';
      const inp = m.querySelector('input'); if (inp) { inp.focus(); inp.select(); }
    },
    async addSetTo(pid) {
      const g = Graph.el(), ids = Graph.setIds();
      const name = pid ? null : ((g.querySelector('[data-gin=plname]') || {}).value || '').trim();
      if (!pid && !name) { toast('请输入歌单名'); return; }
      Graph.closeMenu();
      await toPlaylist(ids, pid, name);
    },

    // right edge of the related-songs panel when it's showing (0 when folded away)
    panelRight() {
      const g = Graph.el(), p = g && g.querySelector('.gpanel.rel');
      if (!p || p.classList.contains('gone') || !p.offsetWidth || Graph.gs.panel === false) return 0;
      return p.getBoundingClientRect().right - g.getBoundingClientRect().left;
    },
    // narrow window: shorter labels on top; narrower still: the card keeps only 播放, and no detail drawer
    compact() { const g = Graph.el(), c = g && g.querySelector('.gcard'); return !!(g && g.classList.contains('open') && (g.classList.contains('compact') || (c && c.classList.contains('nodetail')))); },
    positionCard() {
      const g = Graph.el(); if (!g || !g.classList.contains('open') || !g.clientWidth) return;   // only for a graph on screen
      const card = g.querySelector('.gcard'), zoom = g.querySelector('.gzoom');
      const W = g.clientWidth;
      g.classList.toggle('narrow', W < 1400);
      g.classList.toggle('compact', W < 1020);
      let dr = Drawer.el(), drawerOpen = dr && dr.classList.contains('open');
      const dw = drawerOpen ? (dr.offsetWidth || 400) : 0;
      // top bar: stops at the drawer; if it still doesn't fit, drop the small labels, then the search box
      const bar = g.querySelector('.gbar');
      if (bar) {
        const right = dw ? dw + 16 : 20;
        bar.style.right = right + 'px';   // slides (with the zoom buttons right under the search box)
        // fit test against where the bar is going, not its width mid-slide
        const avail = W - bar.offsetLeft - right;
        const need = () => { const kids = [...bar.children].filter((k) => !k.classList.contains('gsp') && getComputedStyle(k).display !== 'none'); return kids.reduce((a, k) => a + k.offsetWidth, 0) + (parseFloat(getComputedStyle(bar).columnGap) || 12) * (kids.length - 1); };
        g.classList.remove('tight', 'tighter');
        if (need() > avail) g.classList.add('tight');
        if (need() > avail) g.classList.add('tighter');
      }
      // The card sits between the panel and the zoom buttons, centred when there is room, and stays put when the
      // detail drawer opens: 详情 is offered only while the drawer fits to its right. Too tight even for that → only 播放.
      const lo = Math.max(20, Graph.panelRight() + 16), hi = W - 20;
      card.style.transform = 'none';
      card.classList.remove('cardmin', 'nodetail');
      card.style.maxWidth = Math.max(220, hi - lo) + 'px';
      if (card.offsetWidth && card.scrollWidth > card.clientWidth + 1) card.classList.add('cardmin');
      let cw = card.offsetWidth;
      const cl = Math.round(Math.max(lo, Math.min(W / 2 - cw / 2, hi - cw)));
      card.style.left = cl + 'px';
      const dwFull = (dr && dr.offsetWidth) || 400;
      if (cl + cw > W - dwFull - 20 || card.classList.contains('cardmin')) {
        card.classList.add('nodetail');
        if (drawerOpen && !Graph._closingDr) { Graph._closingDr = true; Drawer.close(); Graph._closingDr = false; drawerOpen = false; }
        cw = card.offsetWidth;
      }
      // zoom buttons: a column right under the search box, lined up with its right edge (moves with it when the drawer opens)
      zoom.style.top = '58px'; zoom.style.bottom = 'auto';
      zoom.style.right = (dw ? dw + 16 : 20) + 'px';
    },

    // ---- search dropdown
    renderResults() {
      const box = Graph.el().querySelector('.gres');
      const q = (Graph.q || '').trim().toLowerCase();
      if (!q) { box.style.display = 'none'; return; }
      const hits = Graph.nodes.filter((n) => n.type === 'song' && ((n.name || '').toLowerCase().includes(q) || (n.artists || '').toLowerCase().includes(q)))
        .sort((a, b) => { const sc = (n) => { const t = (n.name || '').toLowerCase(); return t === q ? 3 : t.endsWith(q) || t.startsWith(q) ? 2 : t.includes(q) ? 1 : 0; }; return sc(b) - sc(a) || b.deg - a.deg; }).slice(0, 8);
      box.innerHTML = hits.length ? hits.map((n, i) => `<div class="r ${i === 0 ? 'sel' : ''}" data-gres="${esc(String(n.id))}">${n.cover ? Covers.html(n.cover, Covers.S) : '<span class="ph"></span>'}
          <div class="t"><div>${esc(n.name)}</div><div style="font-size:11px;opacity:.55">${esc(n.artists || '')}</div></div></div>`).join('')
        : '<div style="padding:8px 10px;font-size:12px;opacity:.5">没有匹配的歌</div>';
      box.style.display = 'block';
    },
    pick(n) {
      if (!n) return;
      const g = Graph.el();
      g.querySelector('.gres').style.display = 'none';
      const inp = g.querySelector('[data-gin=q]'); inp.value = ''; inp.blur(); Graph.q = '';
      if (Graph.only && !Graph.only.has(n.id) && Graph.relMode !== 'two') Graph.only = null;
      Graph.select(n);
      Graph.focusSel(n, Math.max(Graph.view.s, 1.5));
    },
  };
  api.Graph = Graph;
  api.Bar = Bar;
  api.debug = () => ({ dead, scheduled });

  // ================================================================ wiring
  // animation frames stop while the window is minimised; fall back to a timer then
  const nextFrame = (f) => (document.hidden ? setTimeout(f, 60) : requestAnimationFrame(f));
  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    nextFrame(() => {
      scheduled = false;
      Bar.ensure();
      Cols.decorate();
    });
  }
  const ours = (n) => n.nodeType === 1 && (n.classList.contains('mn-td') || n.classList.contains('mn-flash') ||
                                          n.id === 'musicnotion-overlay' || n.id === 'musicnotion-bar' || n.id === 'musicnotion-search');
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') { if (r.target.classList && r.target.classList.contains('tr')) return schedule(); continue; }
      const t = r.target;
      if (t.nodeType === 1 && t.closest && t.closest('.mn-td')) continue;
      if ([...r.addedNodes, ...r.removedNodes].every(ours)) continue;
      return schedule();
    }
  });

  // While a playlist is filtered, block drag-to-reorder: the client would compute positions on the filtered list.
  function onDragStart(e) {
    const pl = NCM.currentPlaylist();
    if (pl && Filter.active(pl.id) && e.target && e.target.closest && e.target.closest('div.tr')) {
      e.preventDefault(); e.stopPropagation();
      toast('筛选或排序时无法拖动，请先清除');
    }
  }

  // Restore a playlist's real track list when leaving its page.
  let lastPath = '';
  function onRoute() {
    const p = NCM.path();
    if (p === lastPath) return;
    const prev = (lastPath.match(/^\/playlist\/(\d+)/) || [])[1];
    lastPath = p;
    if (prev && Filter.orig[prev]) Filter.restore(prev);
    const now = (p.match(/^\/playlist\/(\d+)/) || [])[1];
    if (now && Filter.active(now)) setTimeout(() => Filter.apply(now), 600);
    Pop.close();
    clearTimeout(Sync._autoT); Sync._autoT = setTimeout(() => { UI.checkFresh(); Sync.autoUpdate().catch(() => {}); }, 4000);   // once the list has loaded
  }

  async function ping() {
    try {
      const pg = await rpc('ping'); UI.online = true;
      const older = (a, b) => { const x = String(a || '0').split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== y[i]) return (x[i] || 0) < y[i]; } return false; };
      if (older(pg && pg.version, '0.7.0') && !UI._oldWarned) { UI._oldWarned = true; toast('后台程序版本过旧，请运行文件夹中的 install-autostart.sh', 20000); }
    } catch (e) { UI.online = false; }
    UI.updateStatus();
  }

  // height of NetEase's player bar at the bottom of the window, so our full-height panels stop above it
  function measurePlayer() {
    const W = window.innerWidth, H = window.innerHeight;
    let best = 0;
    for (const x of [W * 0.5, W * 0.25, W * 0.75]) {
      let e = document.elementFromPoint(x, H - 4);
      while (e && e !== document.body) {
        if (ovRoot && e === ovRoot.host) { e = null; break; }
        const r = e.getBoundingClientRect();
        if (r.width > W * 0.6 && r.height >= 40 && r.height <= 140 && Math.abs(r.bottom - H) < 3) best = Math.max(best, H - r.top);
        e = e.parentElement;
      }
    }
    if (best && ovRoot) ovRoot.host.style.setProperty('--mn-player', Math.round(best) + 'px');
    return best;
  }
  api.measurePlayer = measurePlayer;

  function start() {
    const style = document.createElement('style');
    style.id = 'musicnotion-row-style';
    style.textContent = ROW_CSS;
    document.head.appendChild(style);
    Theme.watch();
    overlay();
    ovRoot.addEventListener('click', (e) => { Drawer.onClick(e); });
    document.addEventListener('click', Cols.onCellClick, true);
    document.addEventListener('dragstart', onDragStart, true);
    document.addEventListener('mousedown', Resize.onDown, true);
    document.addEventListener('dblclick', Resize.onDbl, true);
    document.addEventListener('dblclick', Cols._dbl = () => clearTimeout(Cols._tt), true);
    cleanups.push(() => { document.removeEventListener('dblclick', Cols._dbl, true); document.removeEventListener('click', Cols.onCellClick, true); });
    const onScrollish = () => requestAnimationFrame(() => Layout.drawBar());
    window.addEventListener('resize', () => { Layout.update(); measurePlayer(); });
    timers.push(setTimeout(measurePlayer, 3000));
    document.addEventListener('scroll', onScrollish, true);
    cleanups.push(() => { document.removeEventListener('mousedown', Resize.onDown, true); document.removeEventListener('dblclick', Resize.onDbl, true); document.removeEventListener('scroll', onScrollish, true); });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-index', 'data-log'] });
    // the client's store may not exist yet when we load with a fresh page: keep trying until it does
    const subscribe = () => {
      const s = NCM.store();
      if (!s) return false;
      const safe = (f) => { try { f(); } catch (e) { console.warn('[MusicNotion]', e); } };
      cleanups.push(s.subscribe(() => { safe(Filter.onStore); safe(onRoute); safe(Graph.watchVinyl); safe(Sync.watchMaster); }));
      return true;
    };
    if (!subscribe()) { const t = setInterval(() => { if (dead || subscribe()) clearInterval(t); }, 500); timers.push(t); }
    // backup for the play page: also look at its container directly
    timers.push(setInterval(() => { try { Graph.watchVinyl(); } catch (e) { /* ignore */ } }, 150));
    timers.push(setInterval(onRoute, 1000));
    // 历史日推 switches dates by showing another table without new rows: keep the bar and header on the visible one
    timers.push(setInterval(() => { try { if (!dead && document.querySelector('#page_pc_his_daily_recommend, #page_pc_artist, #page_pc_album')) { Bar.ensure(); Cols.header(); Layout.update(); } } catch (e) { /* ignore */ } }, 700));
    timers.push(setInterval(ping, 15000));
    rpc('get_meta', { key: 'columns' }).then((v) => { if (v && typeof v === 'object') { colOn = Object.assign({}, COL_DEFAULT, v); Cols.reset(); } }).catch(() => {});
    rpc('get_meta', { key: 'col_widths' }).then((v) => { if (v && typeof v === 'object') { colW = v; Layout.update(); } }).catch(() => {});
    rpc('get_meta', { key: 'col_order' }).then((v) => { if (Array.isArray(v)) { colOrder = v; Cols.reset(); } }).catch(() => {});
    Props.load().then(() => Cols.reset());
    ping();
    schedule();
    Sync.init();
  }

  api.teardown = () => {
    MetadataRequests.stop();
    observer.disconnect();
    timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    cleanups.forEach((f) => { try { f(); } catch (e) { /* ignore */ } });
    for (const pid of Object.keys(Filter.orig)) Filter.restore(pid);
    document.removeEventListener('click', Cols.onCellClick, true);
    document.removeEventListener('dragstart', onDragStart, true);
    document.removeEventListener('mousedown', Pop.outside, true);
    document.removeEventListener('mousedown', Drawer.outside, true);
    const vw = document.querySelector('.mn-hs'); if (vw) { vw.classList.remove('mn-hs'); vw.style.marginLeft = ''; }
    document.querySelectorAll('.mn-fakehead').forEach((n) => n.remove());
    document.querySelectorAll('.mn-hpad').forEach((n) => n.classList.remove('mn-hpad'));
    document.querySelectorAll('.mn-td, .mn-flash, .mn-rs, #musicnotion-row-style, #musicnotion-layout, #musicnotion-overlay, #musicnotion-bar, #musicnotion-root, .mn-chip')
      .forEach((n) => n.remove());
    document.querySelectorAll('.mn-hide-artists').forEach((n) => n.classList.remove('mn-hide-artists'));
    document.querySelectorAll('#musicnotion-search, #musicnotion-theme').forEach((n) => n.remove());
    document.documentElement.classList.remove('mn-dark');
    document.querySelectorAll('.mn-native-search').forEach((n) => n.classList.remove('mn-native-search'));
    document.querySelectorAll('footer.mn-above, footer.mn-onart').forEach((n) => n.classList.remove('mn-above', 'mn-onart'));
    document.documentElement.classList.remove('mn-graph-open');
    document.querySelectorAll('.thead.mn-pin, .thead.mn-pinned').forEach((n) => { n.classList.remove('mn-pin', 'mn-pinned'); n.style.transform = ''; n.style.background = ''; });
    document.querySelectorAll('[data-mn-cols]').forEach((n) => { delete n.dataset.mnCols; delete n.dataset.mnSig; });
    dead = true;
  };

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
