(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const DONE_KEY = 'khhBatt.done.v1';
  const PREF_KEY = 'khhBatt.pref.v1';
  const REFRESH_MS = 10 * 60 * 1000; // 每 10 分鐘重讀資料檔（伺服器每小時更新一次）
  const STALE_DATA_MIN = 150; // 每小時抓一次；超過 2.5 小時才提醒「可能延遲」
  const APP_VERSION = '2.0.4'; // 改版時同步改 sw.js、version.json、index.html 的 ?v=
  const FLAG = {
    critical: { t: '電量危險', c: 'var(--crit)' },
    low: { t: '電量偏低', c: 'var(--low)' },
    night: { t: '半夜沒充飽', c: 'var(--night)' },
    persist: { t: '連續低電量', c: 'var(--crit)' },
    stale: { t: '沒回報', c: 'var(--stale)' },
  };
  const PROBLEM = ['critical', 'low', 'night', 'persist'];
  let meta = null;         // data/meta.json（全市彙總與門檻，不含學校清單）
  let data = null;         // 本校資料（依上網 IP 判定後載入）
  let schoolFile = '';     // 本校資料檔路徑（查詢服務回傳）
  let dataReadFailed = false;
  let done = load(DONE_KEY, {});
  const pref = Object.assign({ hideDone: false }, load(PREF_KEY, {}));

  function load(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 無痕模式 */ } }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function color(d) {
    if (d.flags.includes('stale')) return 'var(--stale)';
    if (d.battery == null) return 'var(--stale)';
    if (d.battery < data.thresholds.critical) return 'var(--crit)';
    if (d.battery < data.thresholds.low) return 'var(--low)';
    return 'var(--ok)';
  }
  function ago(iso) {
    if (!iso) return '從未回報';
    const m = Math.max(0, (Date.now() - Date.parse(iso)) / 60000);
    if (m < 1) return '剛剛';
    if (m < 60) return `${Math.round(m)} 分鐘前`;
    if (m < 60 * 24) return `${Math.round(m / 60)} 小時前`;
    const d = Math.round(m / 1440);
    return d < 60 ? `${d} 天前` : `${Math.floor(d / 30)} 個月前`;
  }
  function when(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  // 卡片上的短標籤：名稱最後一段（例：111-A01 → A01），太長就截斷
  const shortLabel = (d) => {
    const name = d.name || '';
    const m = /[-_ ]([A-Za-z0-9]+)$/.exec(name);
    const s = m ? m[1] : name;
    return s.length > 8 ? `${s.slice(0, 7)}…` : s;
  };
  // 巡檢分組由抓取程式依本校群組規模選定（d.group）；Jamf 群組順序不可信，
  // 第一個常是「KH All Managed iPad」等全市通用群組，不能直接取 groups[0]。
  const groupOf = (d) => d.group || (d.groups && d.groups.length ? d.groups[0] : '未分組');
  const where = (d) => `${groupOf(d)}・${d.name}`;
  // 勾選以學校為單位保存
  const doneKey = (d) => `${data ? data.name : ''}:${d.id}@${d.reportedAt}`;
  const isDone = (d) => !!done[doneKey(d)];
  const todoColor = (d) => (color(d) === 'var(--ok)' && d.flags.includes('night') ? 'var(--night)' : color(d));
  const batt = (d, c = color(d)) => `<span class="batt" style="--c:${c};--p:${d.battery ?? 0}"><span>${d.battery ?? '?'}%</span></span>`;
  const softHours = () => data.thresholds.softStaleHours || 72;
  const softAgeH = (d) => (d.reportedAt ? (Date.parse(data.generatedAt) - Date.parse(d.reportedAt)) / 3600e3 : 0);
  const isSoft = (d) => !d.flags.includes('stale') && d.reportedAt && softAgeH(d) > softHours();
  const softDaysOf = (d) => Math.floor(softAgeH(d) / 24);
  const tags = (d) => d.flags.filter((f) => FLAG[f]).map((f) => `<span class="tag" style="--t:${FLAG[f].c}">${FLAG[f].t}</span>`).join('')
    + (isSoft(d) ? `<span class="tag tag-soft" style="--t:var(--stale)">${softDaysOf(d)} 天沒回報電量</span>` : '');

  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 2200);
  }

  
  // ── 依上網 IP 判定學校 ───────────────────────────────────
  // 網頁不提供選校功能：查訪客 IP → 向查詢服務（GAS）問所屬學校 →
  // 只載入該校資料。網段對照表只存在查詢服務端，不隨網頁發布；
  // 各校資料檔名為不可猜測的代號，避免列舉他校資料。
  const IP_SOURCES = [
    'https://api.ipify.org?format=json',
    'https://api64.ipify.org?format=json',
    'https://ipapi.co/json/',
  ];

  async function fetchVisitorIp() {
    for (const url of IP_SOURCES) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        const res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(timer);
        if (!res.ok) continue;
        const j = await res.json();
        const ip = j.ip || j.query || '';
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
      } catch { /* 換下一個來源 */ }
    }
    return '';
  }

  function showNotice(html) {
    $('#notice').hidden = false;
    $('#notice').innerHTML = html;
    $('#schoolView').hidden = true;
    $('#printSheetBtn').disabled = true;
  }

  function renderCityLine() {
    // 全市彙總只在判定到學校、載入本校資料後顯示；校外 IP 看不到任何統計
    if (!data || !data.city) return;
    const c = data.city;
    $('#cityLine').textContent = `全市 ${c.schools} 個地點・${c.total.toLocaleString()} 台平板・要檢查 ${c.needCheck} 台・平均電量 ${c.avgBattery == null ? '—' : `${c.avgBattery}%`}`;
  }

  async function fetchMeta() {
    const res = await fetch(`data/meta.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status);
    meta = await res.json();
    applyThresholds(meta.thresholds);
    renderStatus();
  }

  async function fetchSchoolFile(file) {
    const res = await fetch(`${file}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status);
    data = await res.json();
    const valid = new Set(data.devices.map(doneKey));
    const prefix = `${data.name}:`;
    done = Object.fromEntries(Object.entries(done).filter(([k]) => !k.startsWith(prefix) || valid.has(k)));
    save(DONE_KEY, done);
    $('#notice').hidden = true;
    $('#schoolView').hidden = false;
    $('#printSheetBtn').disabled = false;
    $('#schoolTitle').textContent = data.name;
    $('#schoolMeta').textContent = `${data.district}・${data.level}・共 ${data.summary.total} 台平板`;
    renderCityLine();
    renderSchool();
  }

  async function identifySchool() {
    try {
      await fetchMeta();
    } catch {
      showNotice('<h2>讀取資料失敗</h2><p>監控站資料暫時讀不到，請稍後重新整理。</p>');
      return;
    }
    const lookupUrl = meta.lookupUrl || '';
    if (!lookupUrl) {
      showNotice('<h2>尚未設定學校判定服務</h2><p>監控站還沒完成設定（缺少 IP 查詢服務網址），請聯絡資訊組長。</p>');
      return;
    }
    showNotice('<h2>正在依你的網路位置判定學校…</h2><p>請稍候。</p>');
    const ip = await fetchVisitorIp();
    if (!ip) {
      showNotice('<h2>無法取得你的上網 IP</h2><p>請確認網路連線後重新整理；若使用 VPN 或代理伺服器，請先關閉再試。</p>');
      return;
    }
    let hit = null;
    try {
      const res = await fetch(`${lookupUrl}${lookupUrl.includes('?') ? '&' : '?'}ip=${encodeURIComponent(ip)}`, { cache: 'no-store' });
      if (res.ok) hit = await res.json();
    } catch { /* 查詢服務無回應 */ }
    if (!hit || !hit.found || !hit.file) {
      showNotice(`<h2>無法判定你所在的學校</h2><p>你的上網 IP（${esc(ip)}）不在任何學校的網路網段內。請連上學校的 Wi-Fi 或校內網路後重新整理；若你在校內仍看到這個畫面，請聯絡資訊組長確認學校網段。</p>`);
      return;
    }
    schoolFile = hit.file;
    try {
      await fetchSchoolFile(schoolFile);
    } catch {
      showNotice('<h2>讀取學校資料失敗</h2><p>已判定你的學校，但資料暫時讀不到，請稍後重新整理。</p>');
    }
  }

  function applyThresholds(th) {
    if (!th) return;
    const hm = (s) => (s ? s.replace(/^0(\d):/, '$1:') : s);
    const v = { low: th.low, critical: th.critical, lowMinus1: th.low - 1, nightFull: th.nightFull,
      staleDays: Math.round(th.staleHours / 24), softDays: Math.round((th.softStaleHours || 72) / 24), nightStart: hm(th.nightStart), nightEnd: hm(th.nightEnd) };
    document.querySelectorAll('[data-t]').forEach((el) => { if (v[el.dataset.t] != null) el.textContent = v[el.dataset.t]; });
  }

  function renderStatus() {
    if (!meta) return;
    const age = (Date.now() - Date.parse(meta.generatedAt)) / 60000;
    $('#status').className = 'status ' + (age < STALE_DATA_MIN ? 'fresh' : 'old');
    $('#statusText').textContent = `資料更新於 ${when(meta.generatedAt)}（${ago(meta.generatedAt)}）${age >= STALE_DATA_MIN ? '・自動更新可能延遲' : ''}`;
  }

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-id]');
    if (t && !e.target.closest('[data-done]') && data) openDetail(t.dataset.id);
  });

// ── 學校檢視 ─────────────────────────────────────────────
  const staleDays = () => Math.round(data.thresholds.staleHours / 24);
  const nightRange = () => `${(data.thresholds.nightStart || '00:00').replace(/^0(\d):/, '$1:')}–${(data.thresholds.nightEnd || '07:30').replace(/^0(\d):/, '$1:')}`;

  function renderSchool() {
    document.title = `${data.name}｜高雄市 iPad 電量監控站`;
    renderTiles(); renderTodo(); renderCarts(); renderStale();
  }

  function renderTiles() {
    const s = data.summary, th = data.thresholds;
    const lowAll = data.devices.filter((d) => d.battery != null && d.battery < th.low && !d.flags.includes('stale')).length;
    const tiles = [
      { n: s.needCheck, l: '要檢查', sub: '電量有狀況的平板', c: 'var(--brand)', go: '#todo' },
      { n: data.devices.filter((d) => d.flags.includes('critical') && !d.flags.includes('stale')).length, l: `低於 ${th.critical}%`, sub: '最優先處理', c: 'var(--crit)', go: '#todo' },
      { n: data.devices.filter((d) => d.flags.includes('night')).length, l: '半夜沒充飽', sub: `${nightRange()} 回報不到 ${th.nightFull}%`, c: 'var(--night)', go: '#todo' },
      { n: lowAll, l: `全校低於 ${th.low}%`, sub: `共 ${s.total} 台`, c: 'var(--low)', go: '#carts' },
      { n: s.stale, l: `${staleDays()} 天以上沒回報`, sub: '以最後回報時間判斷', c: 'var(--stale)', go: '#staleList' },
    ];
    $('#tiles').innerHTML = tiles.map((t) => `<button class="tile" data-go="${t.go}" style="--c:${t.c}"><div class="num">${t.n}</div><div class="lbl">${t.l}</div><small>${t.sub}</small></button>`).join('');
    $('#tiles').querySelectorAll('.tile').forEach((b) => b.addEventListener('click', () => document.querySelector(b.dataset.go).scrollIntoView({ behavior: 'smooth', block: 'start' })));
  }

  function todoItems() {
    return data.devices
      .filter((d) => !d.flags.includes('stale') && d.flags.some((f) => PROBLEM.includes(f)))
      .sort((a, b) => (isDone(a) - isDone(b)) || groupOf(a).localeCompare(groupOf(b), 'zh-Hant') || (a.battery ?? 999) - (b.battery ?? 999) || a.name.localeCompare(b.name));
  }

  function renderTodo() {
    let items = todoItems();
    const allCount = items.length;
    const checked = items.filter(isDone).length;
    $('#missionProgress').textContent = `待檢查 ${allCount - checked} 台・已標記檢查 ${checked} 台`;
    if (pref.hideDone) items = items.filter((d) => !isDone(d));
    $('#todoList').innerHTML = items.length ? items.map((d) => `
      <article class="todo ${isDone(d) ? 'done' : ''}" style="--c:${todoColor(d)}">
        <div class="mission-energy" aria-label="電量 ${d.battery == null ? '未知' : `${d.battery}%`}">
          <span class="mission-bolt" aria-hidden="true">✦</span><strong>${d.battery ?? '—'}<small>${d.battery == null ? '' : '%'}</small></strong><span>電量</span>
        </div>
        <button class="open" data-id="${d.id}" type="button">
          <div class="mission-heading"><div class="where">${esc(d.name)}</div><span class="mission-state">${isDone(d) ? '✓ 已標記檢查' : '● 待檢查'}</span></div>
          <div class="meta">${esc(groupOf(d))}・${ago(d.reportedAt)}回報${d.trend != null && d.trend !== 0 ? `・比上次${d.trend > 0 ? '多' : '少'} ${Math.abs(d.trend)}%` : ''}</div>
          <div class="mission-bottom"><div class="tags">${tags(d)}</div><span class="mission-detail">查看詳情 →</span></div>
        </button>
        <label class="done-box"><input type="checkbox" data-done="${esc(d.id)}" aria-label="${esc(d.name)}已檢查" ${isDone(d) ? 'checked' : ''}><span>已檢查</span></label>
      </article>`).join('') : `<div class="empty">${allCount ? '已檢查的平板目前已隱藏；取消「隱藏已檢查」可再次查看。' : '目前沒有符合條件的待檢查平板，電量沒回報的平板請另行確認。'}</div>`;
  }

  function groupGroups() {
    const groups = new Map();
    for (const d of data.devices) {
      const k = groupOf(d);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(d);
    }
    return [...groups.keys()].sort((a, b) => a.localeCompare(b, 'zh-Hant'))
      .map((k) => [k, groups.get(k).sort((a, b) => (a.battery ?? 999) - (b.battery ?? 999) || a.name.localeCompare(b.name))]);
  }

  const AGE_TIERS = [{ days: 60, cls: 'age-long', t: '超過 2 個月', short: '逾2月' }, { days: 30, cls: 'age-month', t: '超過 1 個月', short: '逾1月' }];
  const daysSince = (iso) => (iso ? (Date.parse(data.generatedAt) - Date.parse(iso)) / 864e5 : Infinity);
  const ageTier = (iso) => AGE_TIERS.find((x) => daysSince(iso) > x.days);
  const overdueTier = (d) => (d.flags.includes('stale') ? ageTier(d.contactAt) : undefined);

  function renderCarts() {
    const q = ($('#devSearch').value || '').trim().toLowerCase();
    const groups = groupGroups().map(([k, list]) => [k, q ? list.filter((d) => d.name.toLowerCase().includes(q) || groupOf(d).toLowerCase().includes(q) || (d.assetTag || '').toLowerCase().includes(q) || (d.groups || []).some((g) => g.toLowerCase().includes(q))) : list])
      .filter(([, list]) => list.length);
    $('#carts').innerHTML = groups.length ? groups.map(([k, list]) => {
      const bad = list.filter((d) => !d.flags.includes('stale') && d.flags.some((f) => PROBLEM.includes(f))).length;
      const stale = list.filter((d) => d.flags.includes('stale')).length;
      const unknown = list.filter((d) => d.battery == null && !d.flags.includes('stale')).length;
      const overdue = list.filter((d) => overdueTier(d)).length;
      const soft = list.filter(isSoft).length;
      return `<div class="cart pixel-cart"><div class="cart-head pixel-cart-head"><div><span class="pixel-caption">群組</span><h3>${esc(k)}</h3></div>
        <span class="sum">${list.length} 台${bad ? `・<b>${bad} 台要注意</b>` : (stale || unknown ? '' : '・正常')}${stale ? `・${stale} 台電量過期` : ''}${soft ? `・<span class="sum-soft">${soft} 台 ${Math.round(data.thresholds.softStaleHours / 24)} 天沒回報</span>` : ''}${overdue ? `・<b class="sum-overdue">${overdue} 台逾 1 個月</b>` : ''}${unknown ? `・${unknown} 台電量未知` : ''}</span></div>
        <div class="slots">${list.map((d) => {
          const old = d.flags.includes('stale');
          const unknown = d.battery == null;
          const warning = !old && d.flags.some((f) => PROBLEM.includes(f));
          const reasons = d.flags.filter((f) => PROBLEM.includes(f)).map((f) => FLAG[f].t);
          const tier = overdueTier(d);
          const soft = isSoft(d);
          const status = old ? `沒回報${tier ? `，${tier.t}` : ''}` : unknown ? `資料不足${reasons.length ? `，${reasons.join('、')}` : ''}` : warning ? reasons.join('、') : '電量正常';
          const severity = old ? 'old' : unknown ? 'missing' : d.flags.includes('critical') ? 'critical' : d.flags.includes('low') ? 'low' : warning ? 'review' : 'normal';
          const secondary = !old ? `${d.flags.includes('night') ? '夜' : ''}${d.flags.includes('persist') ? '續' : ''}` : '';
          const stateText = { old: tier ? tier.short : '沒回報', missing: '未知', critical: '危險', low: '偏低', review: '待查', normal: soft ? `${softDaysOf(d)}天` : '' }[severity];
          const label = `${d.name}，電量${unknown ? '未知' : `${d.battery}%`}，${status}，${ago(d.reportedAt)}回報，點擊查看詳情`;
          return `<div class="slot-cell"><button class="slot ${tier ? tier.cls : ''} status-${severity} ${old ? 'stale' : ''} ${soft ? 'soft' : ''} ${unknown ? 'unknown' : ''} ${warning ? 'flag' : ''} ${secondary ? 'has-secondary' : ''}"
            style="--c:${color(d)};--p:${Math.max(0, Math.min(100, Number(d.battery) || 0))};--o:${d.flags.includes('night') || d.flags.includes('persist') ? 'var(--night)' : color(d)}" data-id="${esc(d.id)}" type="button" title="${esc(label)}" aria-label="${esc(label)}">
            <span class="slot-top"><span class="n">${esc(shortLabel(d))}</span><span class="slot-state" aria-hidden="true">${secondary || (old || unknown ? '?' : warning ? '!' : '·')}</span></span>
            <span class="v">${unknown ? '—' : d.battery}<small>${unknown ? '' : '%'}</small></span>
            ${stateText ? `<span class="slot-status" aria-hidden="true">${stateText}</span>` : ''}
            <span class="pixel-meter" aria-hidden="true"><span class="pixel-meter-fill"></span></span>
          </button></div>`;
        }).join('')}</div><div class="pixel-cart-foot" aria-hidden="true"><span>■ ■ ■</span><span>點選平板查看詳情 ▸</span></div></div>`;
    }).join('') : '<div class="empty">沒有符合搜尋的平板。</div>';
  }

  function staleItem(d) {
    const tier = ageTier(d.contactAt);
    return `<div class="stale-item ${tier ? tier.cls : ''}"><button class="stale-open" data-id="${esc(d.id)}" type="button" title="${esc(d.name)}：查看詳情"><b>${esc(d.name)}<span>${d.battery ?? '?'}%</span></b><small>${d.contactAt ? `${ago(d.contactAt)}回報` : '從未回報'}</small>${tier ? `<em>⚠ ${tier.t}</em>` : ''}</button></div>`;
  }

  function renderStale() {
    const list = data.devices.filter((d) => d.flags.includes('stale') && ageTier(d.contactAt))
      .sort((a, b) => (Date.parse(a.contactAt) || 0) - (Date.parse(b.contactAt) || 0));
    $('#priorityList').hidden = !list.length;
    $('#priorityList').innerHTML = list.length ? `<h3>🚨 優先聯繫：超過 1 個月沒回報<span>（${list.length} 台）</span></h3>
      <div class="stale-items">${list.map(staleItem).join('')}</div>` : '';
    const html = groupGroups().map(([label, devs]) => {
      const st = devs.filter((d) => d.flags.includes('stale'));
      if (!st.length) return '';
      return `<div class="cart stale-cart"><div class="cart-head"><h3>${esc(label)}</h3>
        <span class="sum">${st.length} 台沒回報・共 ${devs.length} 台</span></div>
        <div class="stale-items">${st.map(staleItem).join('')}</div></div>`;
    }).join('');
    $('#staleList').innerHTML = html || `<div class="empty">全部平板 ${staleDays()} 天內都有回報 👍</div>`;
  }

  function chart(hist) {
    if (!hist || hist.length < 2) return '<p class="chart-cap">電量紀錄還不夠多，監控站會持續累積（最多 14 天的每日最低電量）。</p>';
    const W = 560, H = 180, P = 28;
    const x = (i) => P + (i / Math.max(1, hist.length - 1)) * (W - P * 2);
    const y = (v) => H - P - (v / 100) * (H - P * 2);
    const pts = hist.map(([, v], i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="每日最低電量圖">
      <line x1="${P}" x2="${W - P}" y1="${y(data.thresholds.low)}" y2="${y(data.thresholds.low)}" stroke="#e8890c" stroke-dasharray="4 4"/>
      <text x="${P}" y="${y(data.thresholds.low) - 4}" font-size="11" fill="#e8890c">${data.thresholds.low}%</text>
      <line x1="${P}" x2="${W - P}" y1="${y(0)}" y2="${y(0)}" stroke="#ddd"/>
      <line x1="${P}" x2="${W - P}" y1="${y(100)}" y2="${y(100)}" stroke="#eee"/>
      <polyline points="${pts}" fill="none" stroke="#1f6f5c" stroke-width="2.5" stroke-linejoin="round"/>
      ${hist.map(([t, v], i) => `<circle cx="${x(i)}" cy="${y(v)}" r="3.5" fill="#1f6f5c"><title>${t} 最低 ${v}%</title></circle>`).join('')}
      <text x="${P}" y="${H - 6}" font-size="11" fill="#777">${hist[0][0]}</text>
      <text x="${W - P}" y="${H - 6}" font-size="11" fill="#777" text-anchor="end">${hist[hist.length - 1][0]}</text>
    </svg><p class="chart-cap">每個點是當天回報過的最低電量（最多 14 天）。</p>`;
  }

  function advice(d) {
    if (d.flags.includes('stale')) return `這台超過 ${staleDays()} 天沒回報，電量是舊資料。請找到平板，接上充電線開機並連上 Wi-Fi，回報後就會更新。`;
    if (isSoft(d) && !d.flags.some((f) => PROBLEM.includes(f))) return `這台已經 ${softDaysOf(d)} 天沒回報電量，畫面上的電量是舊的。週末或連假放在車上沒充電、沒連網很常見，先不用緊張；若上課前還是沒回報，請喚醒平板並連上 Wi-Fi。超過 ${staleDays()} 天才會標成「沒回報」。`;
    if (d.flags.includes('night')) return '這台半夜回報時電量未達門檻。若當時放在充電車上，請檢查充電線、接頭及插座，也可以換一條線試試看。';
    if (d.flags.includes('persist')) return `連續兩次回報都低於 ${data.thresholds.low}% 而且沒有明顯回升。若已放回充電車，請檢查充電線是否插好、線材是否損壞。`;
    if (d.flags.includes('critical')) return '電量非常低，下一堂課可能撐不住。如果它現在在充電車上，請確認充電線有插好（螢幕應該會出現充電閃電符號）。';
    if (d.flags.includes('low')) return '電量偏低。如果剛下課才放回車上是正常的；若放回車上好幾個小時還是偏低，就要檢查充電線。';
    if (d.battery == null) return '目前沒有電量資料，請確認平板是否已開機、連網並回報。';
    return '電量正常 👍';
  }

  function openDetail(id) {
    const d = data.devices.find((x) => x.id === id); if (!d) return;
    $('#detailBody').innerHTML = `
      <h3>${esc(d.name)}</h3>
      <div class="tags" style="margin-top:6px">${tags(d) || (d.battery == null ? '<span class="tag" style="--t:var(--stale)">電量未知</span>' : '<span class="tag" style="--t:var(--ok)">正常</span>')}</div>
      <dl>
        <dt>目前電量</dt><dd>${batt(d)}</dd>
        <dt>學校</dt><dd>${esc(data.name)}</dd>
        <dt>巡檢分組</dt><dd>${esc(groupOf(d))}</dd>
        <dt>Jamf 群組</dt><dd>${esc((d.groups || []).join('、') || '（未設定）')}</dd>
        <dt>資產編號</dt><dd>${esc(d.assetTag || '—')}</dd>
        <dt>機型</dt><dd>${esc(d.model)}</dd>
        <dt>iPadOS</dt><dd>${esc(d.os || '—')}</dd>
        <dt>最後回報時間</dt><dd>${when(d.reportedAt)}（${ago(d.reportedAt)}）</dd>
      </dl>
      <div class="advice">💡 ${advice(d)}</div>
      ${chart(d.history)}`;
    $('#detail').showModal();
  }

  document.addEventListener('change', (e) => {
    const id = e.target.dataset?.done; if (!id || !data) return;
    const d = data.devices.find((x) => x.id === id);
    if (e.target.checked) done[doneKey(d)] = Date.now(); else delete done[doneKey(d)];
    save(DONE_KEY, done); renderTodo();
  });
  $('#detail').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  $('#hideDone').checked = pref.hideDone;
  $('#hideDone').addEventListener('change', (e) => { pref.hideDone = e.target.checked; save(PREF_KEY, pref); renderTodo(); });
  $('#devSearch').addEventListener('input', () => data && renderCarts());
  $('#copyList').addEventListener('click', async () => {
    const items = todoItems().filter((d) => !isDone(d));
    const text = items.length ? [`${data.name} iPad 電量待檢查（${when(data.generatedAt)}）`, ...items.map((d) => `・${d.name}：${d.battery}%（${d.flags.filter((f) => FLAG[f]).map((f) => FLAG[f].t).join('、')}）`)].join('\n') : '目前沒有需要檢查的平板';
    try { await navigator.clipboard.writeText(text); toast(`已複製 ${items.length} 台的清單，可以貼到 LINE`); } catch { toast('複製失敗，請手動選取'); }
  });

  // ── 列印巡檢單（所選學校）───────────────────────────────
  const MARK = { critical: '危', low: '低', night: '夜', persist: '續', stale: '久' };
  const isProblem = (d) => !d.flags.includes('stale') && d.flags.some((f) => PROBLEM.includes(f));
  const marks = (d) => (d.flags.includes('stale') ? ['stale'] : d.flags.filter((f) => MARK[f])).map((f) => MARK[f]).join('');

  function buildPrintSheet() {
    if (!data) return;
    const th = data.thresholds;
    const now = new Date().toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const todo = data.devices.filter(isProblem)
      .sort((a, b) => groupOf(a).localeCompare(groupOf(b), 'zh-Hant') || (a.battery ?? 999) - (b.battery ?? 999));
    const legend = `<div class="ps-legend">
      <span><i class="ps-ok"></i>${th.low}% 以上</span><span><i class="ps-low"></i>${th.critical}–${th.low - 1}%</span>
      <span><i class="ps-crit"></i>低於 ${th.critical}%</span><span><i class="ps-stale"></i>${staleDays()} 天以上沒回報</span>
      <span class="ps-key">粗框＋□＝要檢查　危＝低於 ${th.critical}%　低＝低於 ${th.low}%　夜＝半夜沒充飽　續＝連續低電量　久＝很久沒回報</span></div>`;
    const rows = todo.map((d) => `<tr>
      <td class="ps-where">${esc(groupOf(d))}<b>${esc(d.name)}</b></td>
      <td class="ps-num">${d.battery ?? '?'}%</td>
      <td>${d.flags.filter((f) => FLAG[f] && f !== 'stale').map((f) => FLAG[f].t).join('、')}</td>
      <td class="ps-small">${when(d.reportedAt)} 回報</td>
      <td class="ps-checks">□ 換線後會充　□ 換一格會充<br>□ 平板充電孔　□ 其他：＿＿＿＿</td></tr>`).join('');
    const groups = groupGroups().map(([label, list]) => {
      const bad = list.filter(isProblem).length;
      const stale = list.filter((d) => d.flags.includes('stale')).length;
      const cells = list.map((d) => {
        let cls;
        if (d.flags.includes('stale')) cls = 'stale';
        else if (d.flags.includes('critical')) cls = 'crit';
        else if ((d.battery ?? 0) < th.low) cls = 'low';
        else cls = 'ok';
        if (isProblem(d)) cls += ' flag';
        return `<div class="ps-slot ${cls}"><span class="n">${esc(shortLabel(d))}</span><span class="v">${d.battery ?? '?'}%</span><span class="m">${marks(d) || '&nbsp;'}</span>${isProblem(d) ? '<span class="box">□</span>' : ''}</div>`;
      }).join('');
      return `<section class="ps-cart"><h3>${esc(label)}<small>${list.length} 台${bad ? `・要檢查 ${bad} 台` : (stale ? '' : '・正常')}${stale ? `・沒回報 ${stale} 台` : ''}</small></h3><div class="ps-grid">${cells}</div></section>`;
    }).join('');
    const staleCount = data.devices.filter((d) => d.flags.includes('stale')).length;
    $('#printSheet').innerHTML = `
      <header class="ps-head"><h1>🔌 iPad 巡檢單</h1>
        <p>${esc(data.name)}・資料時間 ${when(data.generatedAt)}・列印時間 ${now}・要檢查 ${todo.length} 台</p></header>
      ${legend}
      <h2>一、今天要去檢查的平板（${todo.length} 台）</h2>
      ${todo.length ? `<table class="ps-table"><thead><tr><th>群組／裝置</th><th>電量</th><th>問題</th><th>回報時間</th><th>現場檢查結果</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="ps-empty">目前沒有需要檢查的平板 🎉</p>'}
      ${staleCount ? `<p class="ps-note">另有 ${staleCount} 台 ${staleDays()} 天以上沒回報，格子圖中以「久」與虛線框標示，可以順便確認。</p>` : ''}
      <h2 class="ps-break">二、各群組格子圖</h2>
      ${legend}
      <div class="ps-carts">${groups}</div>
      <p class="ps-foot">印出後電量仍會變動，以現場平板右上角的電量為準；修好的平板當晚充飽後，網頁上的標記會自動消失。</p>`;
  }

  $('#printSheetBtn').addEventListener('click', () => {
    if (!data) { toast('學校資料尚未載入'); return; }
    buildPrintSheet();
    window.print();
  });
  window.addEventListener('beforeprint', buildPrintSheet);

  // ── 新版本通知 ──────────────────────────────────────────
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const RELOAD_KEY = 'khhBatt.reloadedFor';
  let swReg = null;
  let newVersion = null;
  let wantReload = false;

  function showUpdate(ver) {
    newVersion = ver;
    $('#updateVer').textContent = `v${ver}`;
    $('#updateBar').hidden = false;
  }

  async function checkVersion() {
    try {
      const res = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return;
      const { version } = await res.json();
      if (!version || version === APP_VERSION) {
        sessionStorage.removeItem(RELOAD_KEY);
        return;
      }
      if (swReg) swReg.update().catch(() => {});
      showUpdate(version);
    } catch { /* 斷線時略過 */ }
  }

  function applyUpdate() {
    $('#updateBar').hidden = true;
    const waiting = swReg && swReg.waiting;
    const already = sessionStorage.getItem(RELOAD_KEY) === newVersion;
    sessionStorage.setItem(RELOAD_KEY, newVersion || '');
    if (waiting && !already) {
      wantReload = true;
      waiting.postMessage({ type: 'SKIP_WAITING' });
      setTimeout(() => location.reload(), 3000);
    } else if (already) {
      location.replace(`${location.pathname}?v=${encodeURIComponent(newVersion)}`);
    } else {
      location.reload();
    }
  }

  $('#updateNow').addEventListener('click', applyUpdate);
  $('#updateLater').addEventListener('click', () => { $('#updateBar').hidden = true; });

  if ('serviceWorker' in navigator) {
    if (isLocal) {
      navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
    } else {
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (wantReload) location.reload(); });
      navigator.serviceWorker.register('sw.js').then((reg) => {
        swReg = reg;
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) checkVersion();
          });
        });
      }).catch(() => {});
    }
  }

  identifySchool();
  checkVersion();
  setInterval(() => { if (schoolFile) { fetchMeta().catch(() => {}); fetchSchoolFile(schoolFile).catch(() => {}); } }, REFRESH_MS);
  setInterval(checkVersion, REFRESH_MS);
  setInterval(() => meta && renderStatus(), 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
})();
