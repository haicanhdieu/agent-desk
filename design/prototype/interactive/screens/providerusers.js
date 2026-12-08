/* Provider users (docs/superpowers/specs/2026-12-08-provider-user-mapping-design.md, "UI and Storybook").
   Live screen: Settings > Connections > <connection> > Provider users (#/o/<org>/settings/connections/<id>/people).
   An admin maps a provider account (GitHub login or id, Jira account id) to an Agent Desk member, and removes mappings.
   Built from the ProviderUsers* boards. Everything is fake data in memory; Reset restores it.
   Needs permission connection-user-mapping:read/create/delete: in this prototype, Org owner and Org admin. */
(function () {
  'use strict';
  const AD = window.AD;
  const esc = AD.esc;
  const I = AD.I;
  const MAIN = AD.MAIN;
  const card = 'border:1px solid var(--line);border-radius:10px;background:var(--panel)';

  /* ---------- the route: #/o/<org>/settings/connections/<connection>/people ---------- */
  const resolve = AD.resolve;
  AD.resolve = function (route) {
    const p = route.parts;
    if (p[0] === 'o' && p[1] && p[2] === 'settings' && p[3] === 'connections' && p[4] && p[5] === 'people' && p.length === 6 && !(AD.orgSuspendedView && AD.orgSuspendedView(p[1], route.q))) {
      return { screen: 'settings.connections.people', params: { org: p[1], tab: 'connections', conn: p[4] } };
    }
    return resolve(route);
  };

  /* ---------- fake data ---------- */
  // Provider accounts each connection can list: { id, login, name, kind } where kind is user, bot, app or deleted.
  const OUTSIDE = {
    github: [
      { id: '9034417', login: 'kim-harlow', name: 'Kim Harlow', kind: 'user' },
      { id: '9188202', login: 'kimberly-ng', name: 'Kimberly Ng', kind: 'user' },
      { id: '49699333', login: 'dependabot', name: 'Dependabot', kind: 'bot' },
      { id: '80211456', login: 'agentdesk-bot', name: 'Agent Desk app', kind: 'app' },
      { id: '10137', login: 'ghost', name: 'Deleted user', kind: 'deleted' },
    ],
    jira: [
      { id: '5b10a2844c20165700ede21g', login: 'kim.harlow', name: 'Kim Harlow', kind: 'user' },
      { id: '712020:3f9c1a', login: 'automation-for-jira', name: 'Automation for Jira', kind: 'app' },
    ],
    gitlab: [{ id: '3341', login: 'gitlab-bot', name: 'GitLab bot', kind: 'bot' }],
    trello: [{ id: '5f8a1c0e', login: 'butler', name: 'Butler', kind: 'bot' }],
  };
  const KIND_REASON = { bot: 'Bot account', app: 'App account', deleted: 'Deleted user' };
  const RESERVED = ['priya-natarajan', 'theo-brandt', 'ari-k']; // members left unmapped so Add has someone to map

  const S = () => AD.state.pu || (AD.state.pu = { maps: {}, dir: {} });
  const memberName = (slug, uid) => { const m = AD.memberOf(slug, uid); return m ? m.name || m.handle : uid; };
  const memberEmail = (uid) => (AD.USERS[uid] && AD.USERS[uid].email) || uid + '@example.com';
  const MEMBER_MAIL = { 'kim-hale': 'kim.hale@harborlabs.dev', 'jordan-wu': 'jordan.wu@harborlabs.dev', 'lee-park': 'lee.park@harborlabs.dev', 'mira-chen': 'mira.chen@example.com', 'theo-brandt': 'theo.brandt@example.com' };
  const mail = (uid) => MEMBER_MAIL[uid] || memberEmail(uid);
  const orgMembers = (slug) => (AD.state.members[slug] || []).slice();
  const accountId = (k, i) => (k === 'jira' ? '5b10a28' + (40000 + i * 137) + 'ed' : String(4100000 + i * 7919));

  function directory(slug, c) {
    const s = S();
    const key = slug + ':' + c.id;
    if (!s.dir[key]) {
      const k = c.k;
      const own = orgMembers(slug).map((m, i) => ({ id: accountId(k, i), login: k === 'jira' ? m.handle.replace(/-/g, '.') : m.handle, name: m.name || m.handle, kind: 'user', uid: m.uid }));
      s.dir[key] = own.concat(OUTSIDE[k] || []);
    }
    return s.dir[key];
  }
  function mappings(slug, c) {
    const s = S();
    const key = slug + ':' + c.id;
    if (!s.maps[key]) {
      s.maps[key] = slug === 'harbor-labs' && c.k === 'github'
        ? directory(slug, c).filter((a) => a.uid && !RESERVED.includes(a.uid)).map((a) => ({ id: 'm-' + a.id, pid: a.id, login: a.login, uid: a.uid }))
        : [];
    }
    return s.maps[key];
  }
  const findConn = (slug, id) => AD.connList(slug).find((x) => x.id === id);
  const mark = (k, sm) => `<span class="avatar bot${sm ? ' sm' : ''}" aria-hidden="true">${esc(AD.connPROV[k].mono)}</span>`;

  /* ---------- page state ---------- */
  const U = () => AD.ui.pu || (AD.ui.pu = { gone: false, notFound: false });
  const reqErr = (title) => ({ title, reqId: AD.reqId() });

  /* ---------- page ---------- */
  function header(c, can) {
    const P = AD.connPROV[c.k];
    return `<div class="s-ph"><div class="s-ph-title"><div class="row" style="gap:10px;flex-wrap:wrap"><h1 tabindex="-1">Provider users</h1><span class="lbl">${esc(P.name)} · ${esc(AD.connAccount ? AD.connAccount(c.k) : '')}</span></div><div class="s-ph-meta"><span class="muted" style="font-size:13px">Who each ${esc(P.name)} account is in Agent Desk. A comment from a mapped account starts runs as that person.</span></div></div>${can ? `<div class="s-ph-actions"><button class="btn primary" data-act="pu-add" id="pu-add-btn">Add mapping</button></div>` : ''}</div>`;
  }
  function rowHtml(slug, c, m, can, busy) {
    const P = AD.connPROV[c.k];
    const btn = can ? `<button class="btn" data-act="pu-rm-open" data-id="${esc(m.id)}" aria-label="Remove the mapping for @${esc(m.login)}"${busy ? ' disabled aria-busy="true"' : ''}>${busy ? 'Removing…' : 'Remove'}</button>` : '';
    return `<tr${busy ? ' aria-busy="true"' : ''}><td data-label="${esc(P.name)} user"><span class="row" style="gap:10px;min-width:0">${mark(c.k, true)}<span style="display:flex;flex-direction:column;min-width:0"><span class="mono" style="font-weight:500">@${esc(m.login)}</span><span class="faint mono" style="font-size:12px">id ${esc(m.pid)}</span></span></span></td><td data-label="Agent Desk user"><span style="display:flex;flex-direction:column;min-width:0"><span style="font-weight:500">${esc(memberName(slug, m.uid))}</span><span class="muted" style="font-size:12.5px">${esc(mail(m.uid))}</span></span></td><td style="text-align:right">${btn}</td></tr>`;
  }
  const notWorking = (c) => `<div class="banner warn" role="status" style="align-items:center"><span class="b-ico">${I.warn}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600">${esc(AD.connPROV[c.k].name)} no longer accepts this connection.</b><span class="muted" style="font-size:13px">This connection cannot list users. Reconnect it first.</span></div><a href="${AD.href('/o/' + AD.cur.params.org + '/settings/connections')}" class="btn">Open Connections</a></div>`;

  AD.screens['settings.connections.people'] = {
    title: 'Settings, Provider users',
    snaps: () => AD.snapGroup(AD.boardNames(/^ProviderUsers/)),
    after(stage) {
      const d = AD.ui.dialog;
      if (d && d.type === 'pumap' && d.focus) {
        const el = stage.querySelector('#' + d.focus);
        if (el) { el.focus(); if (el.setSelectionRange && typeof el.value === 'string' && d.caret !== false) { const n = el.value.length; el.setSelectionRange(n, n); } }
        d.focus = null;
      }
    },
    render(ctx) {
      if (ctx.scen !== 'live' && AD.B[ctx.scen]) return AD.boardOut(ctx.scen);
      const slug = ctx.orgSlug;
      const can = ctx.perm.connections; // connection-user-mapping:read, create and delete go with the org admin roles
      if (!can || U().forbidden) return AD.settingsForbidden(ctx, 'connections');
      const c = findConn(slug, ctx.params.conn);
      if (!c || U().notFound) return AD.settingsOut(ctx, 'connections', `<main style="${MAIN}"><div class="banner err" role="alert" style="align-items:center"><span class="b-ico">${I.warn}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600">Not found</b><span class="muted" style="font-size:13px">This connection does not exist, or you cannot see it.</span></div><a href="${AD.href('/o/' + slug + '/settings/connections')}" class="btn">Open Connections</a></div></main>`);
      const P = AD.connPROV[c.k];
      const empty = `<main style="${MAIN}">${header(c, true)}<div style="${card};padding:32px 16px;display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center"><h3>No provider users mapped yet</h3><p class="muted" style="font-size:13.5px;max-width:56ch">Comments from unmapped accounts start no runs. Map a ${esc(P.name)} account to one of your people to let it start runs as them.</p><button class="btn primary" style="margin-top:6px" data-act="pu-add" id="pu-add-btn">Add mapping</button></div></main>`;
      const std = AD.settingsStd(ctx, 'connections', { empty });
      if (std) return std;
      if (c.h === 'reconnect') return AD.settingsOut(ctx, 'connections', `<main style="${MAIN}">${header(c, false)}${notWorking(c)}</main>`);
      const list = mappings(slug, c);
      if (!list.length) return AD.settingsOut(ctx, 'connections', empty, dialog(ctx, c));
      const pg = AD.slice(list, Number(ctx.q.page) || 1);
      const busyId = AD.ui.pu && AD.ui.pu.busyId;
      const table = `<div style="${card};overflow:hidden"><table><thead><tr><th>${esc(P.name)} user</th><th>Agent Desk user</th><th style="width:110px"><span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">Actions</span></th></tr></thead><tbody>${pg.rows.map((m) => rowHtml(slug, c, m, true, busyId === m.id)).join('')}</tbody></table></div>${AD.pager(pg)}`;
      const note = AD.ui.pu && AD.ui.pu.note ? AD.errBanner(AD.ui.pu.note) : '';
      return AD.settingsOut(ctx, 'connections', `<main style="${MAIN}">${header(c, true)}${note}${table}</main>`, dialog(ctx, c));
    },
  };

  /* ---------- dialogs ---------- */
  function dialog(ctx, c) {
    const d = AD.ui.dialog;
    if (!d) return '';
    if (d.type === 'purm') return rmDialog(ctx, c, d);
    if (d.type === 'pumap') return addDialog(ctx, c, d);
    return '';
  }
  function rmDialog(ctx, c, d) {
    const P = AD.connPROV[c.k];
    const title = `Remove the mapping for @${d.login}?`;
    const err = d.err ? AD.errBanner(d.err) : '';
    return AD.dialog({ label: title, w: 480, body: `<h2 style="font-size:18px">${esc(title)}</h2>${err}<p class="muted" style="font-size:13.5px">Comments from this ${esc(P.name)} account stop starting runs.</p>`, foot: `<button class="btn ghost" data-act="dialog-close" id="pu-cancel"${d.busy ? ' disabled' : ''}>Cancel</button><button class="btn solid-danger" data-act="pu-rm-save"${d.busy ? ' disabled aria-busy="true"' : ''}>${d.busy ? 'Removing…' : 'Remove'}</button>` });
  }
  const optStyle = (sel, dis) => `display:flex;align-items:center;gap:8px;height:40px;flex:0 0 40px;padding:0 10px;border-radius:6px;min-width:0;${sel ? 'background:var(--raised);' : ''}${dis ? 'opacity:.6;cursor:not-allowed;' : 'cursor:pointer;'}`;
  function matches(list, q) {
    const t = q.trim().toLowerCase().replace(/^@/, '');
    return (t ? list.filter((a) => a.login.toLowerCase().includes(t) || a.name.toLowerCase().includes(t) || a.id.includes(t)) : list).slice(0, 50);
  }
  function provList(c, d, dir) {
    const P = AD.connPROV[c.k];
    if (d.listState === 'loading') return `<div aria-busy="true" role="status" aria-label="Loading ${esc(P.name)} users" style="border:1px solid var(--line2);border-radius:6px;background:var(--panel);padding:8px;display:flex;flex-direction:column;gap:8px">${[1, 2, 3, 4, 5].map(() => '<span aria-hidden="true" class="s-skel" style="height:24px;width:100%"></span>').join('')}</div>`;
    if (d.listState === 'error') return `<div class="banner err" role="alert" style="align-items:center"><span class="b-ico">${I.warn}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600">${esc(P.name)} could not be reached. Try again.</b><span style="font-size:12px" class="muted">Request ID: <code class="mono" style="color:var(--text);font-size:12px">${esc(d.listReq || '')}</code></span></div><button class="btn" data-act="pu-retry">${I.retry || ''}Retry</button></div>`;
    if (!d.open) return '';
    const res = matches(dir, d.q || '');
    if (!res.length) return `<div role="listbox" id="pu-list" aria-label="${esc(P.name)} users" style="border:1px solid var(--line2);border-radius:6px;background:var(--panel);padding:4px"><p class="muted" style="font-size:13px;padding:10px">No ${esc(P.name)} users match “${esc(d.q)}”. You can enter a login or id instead.</p></div>`;
    const opts = res.map((a, i) => {
      const dis = KIND_REASON[a.kind];
      const sel = i === (d.active || 0);
      return `<div role="option" id="pu-o${i}" aria-selected="${sel}"${dis ? ' aria-disabled="true"' : ''} aria-setsize="${res.length}" aria-posinset="${i + 1}" data-act="${dis ? 'pu-nop' : 'pu-pick'}" data-id="${esc(a.id)}" style="${optStyle(sel, dis)}">${a.kind === 'user' || a.kind === 'deleted' ? mark(c.k, true) : '<span class="avatar bot sm" aria-hidden="true">BT</span>'}<span class="mono" style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0">@${esc(a.login)}</span><span class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0">${esc(a.name)}</span><span class="grow"></span>${dis ? `<span class="muted" style="font-size:12.5px;white-space:nowrap">${dis}</span>` : ''}<span class="faint mono" style="font-size:12px;white-space:nowrap;flex:0 0 auto">id ${esc(a.id)}</span></div>`;
    }).join('');
    return `<div role="listbox" id="pu-list" aria-label="${esc(P.name)} users" style="max-height:${8 * 40 + 8}px;overflow-y:auto;border:1px solid var(--line2);border-radius:6px;background:var(--panel);padding:4px;display:flex;flex-direction:column">${opts}</div>`;
  }
  function addDialog(ctx, c, d) {
    const slug = ctx.orgSlug;
    const P = AD.connPROV[c.k];
    const dir = directory(slug, c);
    const ro = d.busy ? ' readonly' : '';
    const e = d.errors || {};
    // Reauthorization banner (409 provider-reauthorization-required)
    const reauth = d.reauth ? `<div class="banner warn" role="status" style="align-items:center"><span class="b-ico">${I.warn}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600">${esc(P.name)} no longer accepts this connection.</b><span class="muted" style="font-size:13px">Reconnect it in Connections, then map users.</span></div><a href="${AD.href('/o/' + slug + '/settings/connections')}" class="btn">Open Connections</a></div>` : '';
    let prov;
    if (d.typed) {
      const err = e.prov ? `<span id="pu-e" class="ferr" role="alert">${esc(e.prov)}</span>` : '<span id="pu-h" class="help">Use the stable id, not the display name. The login is only a label.</span>';
      prov = `<div class="field"><label for="pu">${esc(P.name)} login or id</label><div class="row" style="gap:8px"><input id="pu" class="input mono${e.prov ? ' bad' : ''}" value="${esc(d.typedVal || '')}" data-on="pu-typed" aria-describedby="${e.prov ? 'pu-e' : 'pu-h'}"${e.prov ? ' aria-invalid="true"' : ''}${ro || d.looking ? ' readonly' : ''} autocomplete="off"><button class="btn" data-act="pu-lookup"${d.looking || d.busy ? ' disabled aria-busy="true"' : ''}>${d.looking ? 'Looking up…' : 'Look up'}</button></div>${err}<a href="#" class="note" style="align-self:flex-start;color:var(--accent)" data-act="pu-search-mode">Search the list instead</a></div>`;
    } else {
      const chosen = d.prov ? '@' + d.prov.login : d.q || '';
      const err = e.prov ? `<span id="pu-e" class="ferr" role="alert">${esc(e.prov)}</span>` : '<span id="pu-h" class="help">Use the stable id, not the display name. The login is only a label.</span>';
      prov = `<div class="field"><label for="pu">${esc(P.name)} user</label><input id="pu" class="input${e.prov ? ' bad' : ''}" role="combobox" aria-autocomplete="list" aria-expanded="${!!d.open}" aria-controls="pu-list" aria-activedescendant="${d.open ? 'pu-o' + (d.active || 0) : ''}" aria-describedby="${e.prov ? 'pu-e' : 'pu-h'}"${e.prov ? ' aria-invalid="true"' : ''} value="${esc(chosen)}" placeholder="Search ${esc(P.name)} users" data-on="pu-q" data-act="pu-open" autocomplete="off"${ro}>${provList(c, d, dir)}${err}<a href="#" class="note" style="align-self:flex-start;color:var(--accent)" data-act="pu-typed-mode">Enter a login or id</a></div>`;
    }
    // Agent Desk user (org members)
    const members = orgMembers(slug);
    const t = (d.mq || '').trim().toLowerCase();
    const found = (t ? members.filter((m) => (m.name || '').toLowerCase().includes(t) || m.handle.toLowerCase().includes(t)) : members).slice(0, 50);
    const chosenM = d.member ? memberName(slug, d.member) : d.mq || '';
    const mlist = d.mopen ? `<div role="listbox" id="mu-list" aria-label="People" style="max-height:${8 * 36 + 8}px;overflow-y:auto;border:1px solid var(--line2);border-radius:6px;background:var(--panel);padding:4px;display:flex;flex-direction:column">${found.length ? found.map((m, i) => `<div role="option" id="mu-o${i}" aria-selected="${m.uid === d.member}" aria-setsize="${found.length}" aria-posinset="${i + 1}" data-act="pu-member" data-uid="${esc(m.uid)}" style="display:flex;align-items:center;gap:8px;height:36px;flex:0 0 36px;padding:0 10px;border-radius:6px;min-width:0;cursor:pointer;${m.uid === d.member ? 'background:var(--raised)' : ''}"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;min-width:0">${esc(m.name || m.handle)}</span><span class="muted mono" style="white-space:nowrap;flex:0 0 auto">${esc(m.handle)}</span></div>`).join('') : '<p class="muted" style="font-size:13px;padding:10px">No people match.</p>'}</div>` : '';
    const member = `<div class="field"><label for="mu">Agent Desk user</label><input id="mu" class="input${e.member ? ' bad' : ''}" role="combobox" aria-autocomplete="list" aria-expanded="${!!d.mopen}" aria-controls="mu-list"${e.member ? ' aria-invalid="true" aria-describedby="mu-e"' : ''} value="${esc(chosenM)}" placeholder="Search by name or handle" data-on="mu-q" data-act="mu-open" autocomplete="off"${ro}>${mlist}${e.member ? `<span id="mu-e" class="ferr" role="alert">${esc(e.member)}</span>` : ''}</div>`;
    const err = d.err ? AD.errBanner(d.err) : '';
    const title = `Map a ${P.name} user`;
    const foot = `<button class="btn ghost" data-act="dialog-close"${d.busy ? ' disabled' : ''}>Cancel</button><button class="btn primary" data-act="pu-save"${d.busy || d.reauth ? ' disabled' : ''}${d.busy ? ' aria-busy="true"' : ''}>${d.busy ? 'Saving…' : 'Save'}</button>`;
    return AD.dialog({ label: title, w: 520, body: `<h2 style="font-size:18px">${esc(title)}</h2>${err}${reauth}${prov}${member}`, foot });
  }

  /* ---------- actions ---------- */
  const cur = () => { const slug = AD.cur.params.org; return { slug, c: findConn(slug, AD.cur.params.conn) }; };
  const refocus = (id) => { if (AD.ui.dialog) { AD.ui.dialog.focus = id; } };
  AD.acts['pu-go'] = (el) => { AD.ui.menu = null; AD.nav('/o/' + AD.cur.params.org + '/settings/connections/' + el.dataset.id + '/people'); };
  AD.acts['pu-add'] = () => {
    const { c } = cur();
    AD.ui.menu = null; AD.ui.pu = Object.assign(U(), { note: null });
    AD.ui.dialog = { type: 'pumap', listState: 'loading', q: '', open: true, active: 0, prov: null, typed: false, typedVal: '', member: null, mq: '', mopen: false, errors: {}, err: null, busy: false, reauth: false, focus: 'pu' };
    AD.render();
    setTimeout(() => {
      const d = AD.ui.dialog;
      if (!d || d.type !== 'pumap') return;
      const f = AD.takeFail();
      if (f === '409') { d.listState = 'ready'; d.reauth = true; d.open = false; }
      else if (f) { d.listState = 'error'; d.listReq = AD.reqId(); d.open = false; }
      else d.listState = 'ready';
      d.focus = 'pu'; AD.render();
    }, 600);
  };
  AD.acts['pu-retry'] = () => {
    const d = AD.ui.dialog; d.listState = 'loading'; AD.render();
    setTimeout(() => { if (AD.ui.dialog !== d) return; const f = AD.takeFail(); if (f) { d.listState = 'error'; d.listReq = AD.reqId(); } else { d.listState = 'ready'; d.open = true; } d.focus = 'pu'; AD.render(); }, 600);
  };
  AD.acts['pu-open'] = () => { const d = AD.ui.dialog; if (d.busy || d.open || d.listState !== 'ready') return; d.open = true; d.mopen = false; d.focus = 'pu'; d.caret = false; AD.render(); d.caret = undefined; };
  AD.acts['mu-open'] = () => { const d = AD.ui.dialog; if (d.busy || d.mopen) return; d.mopen = true; d.open = false; d.focus = 'mu'; AD.render(); };
  AD.acts['pu-nop'] = () => {};
  AD.acts['pu-pick'] = (el) => {
    const { slug, c } = cur(); const d = AD.ui.dialog;
    const a = directory(slug, c).find((x) => x.id === el.dataset.id);
    if (!a) return;
    d.prov = a; d.q = ''; d.open = false; d.errors = Object.assign({}, d.errors, { prov: null }); d.focus = 'mu'; d.mopen = true; AD.render();
  };
  AD.acts['pu-member'] = (el) => { const d = AD.ui.dialog; d.member = el.dataset.uid; d.mq = ''; d.mopen = false; d.errors = Object.assign({}, d.errors, { member: null }); d.focus = 'mu'; AD.render(); };
  AD.acts['pu-typed-mode'] = (el, e) => { if (e) e.preventDefault(); const d = AD.ui.dialog; d.typed = true; d.open = false; d.prov = null; d.errors = {}; d.focus = 'pu'; AD.render(); };
  AD.acts['pu-search-mode'] = (el, e) => { if (e) e.preventDefault(); const d = AD.ui.dialog; d.typed = false; d.prov = null; d.errors = {}; d.q = ''; d.open = true; d.focus = 'pu'; AD.render(); };
  AD.inputs = AD.inputs || {};
  AD.inputs['pu-q'] = (t) => { const d = AD.ui.dialog; d.q = t.value; d.prov = null; d.open = true; d.active = 0; d.focus = 'pu'; AD.render(); };
  AD.inputs['pu-typed'] = (t) => { const d = AD.ui.dialog; d.typedVal = t.value; d.prov = null; d.errors = Object.assign({}, d.errors, { prov: null }); };
  AD.inputs['mu-q'] = (t) => { const d = AD.ui.dialog; d.mq = t.value; d.member = null; d.mopen = true; d.focus = 'mu'; AD.render(); };
  AD.acts['pu-lookup'] = () => {
    const { slug, c } = cur(); const d = AD.ui.dialog; const P = AD.connPROV[c.k];
    const v = String(d.typedVal || '').trim().replace(/^@/, '');
    d.errors = Object.assign({}, d.errors, { prov: null });
    if (!v) { d.errors.prov = 'Enter a login or id.'; d.focus = 'pu'; AD.render(); return; }
    d.looking = true; AD.render();
    setTimeout(() => {
      if (AD.ui.dialog !== d) return;
      d.looking = false;
      const f = AD.takeFail();
      const a = directory(slug, c).find((x) => x.login.toLowerCase() === v.toLowerCase() || x.id === v);
      if (f) d.errors.prov = P.name + ' could not be reached. Try again.';
      else if (!a) d.errors.prov = `No ${P.name} user with that login or id.`;
      else if (KIND_REASON[a.kind]) d.errors.prov = 'This account cannot be mapped. Bots, app accounts and deleted users have no usable id.';
      else { d.prov = a; d.typed = false; d.focus = 'mu'; d.mopen = true; }
      if (!d.prov) d.focus = 'pu';
      AD.render();
    }, 600);
  };
  AD.acts['pu-save'] = () => {
    const { slug, c } = cur(); const d = AD.ui.dialog; const P = AD.connPROV[c.k];
    if (d.busy) return;
    d.errors = {}; d.err = null;
    if (!d.prov) d.errors.prov = d.typed ? 'Look up the login or id first.' : `Choose a ${P.name} user.`;
    if (!d.member) d.errors.member = 'Choose an Agent Desk user.';
    if (d.errors.prov || d.errors.member) { d.focus = d.errors.prov ? 'pu' : 'mu'; d.caret = false; AD.render(); return; }
    const list = mappings(slug, c);
    d.busy = true; AD.render();
    setTimeout(() => {
      if (AD.ui.dialog !== d) return;
      d.busy = false;
      const f = AD.takeFail();
      if (f === '403') { U().forbidden = true; AD.ui.dialog = null; AD.render(); return; }
      if (f === '404') { U().notFound = true; AD.ui.dialog = null; AD.render(); return; }
      const dup = list.find((m) => m.pid === d.prov.id);
      if (f === '409' || dup) {
        d.errors.prov = dup ? `That ${P.name} user is already mapped to ${memberName(slug, dup.uid)}.` : `That ${P.name} user is already mapped.`;
        d.focus = 'pu'; AD.render(); return;
      }
      if (f) { d.err = reqErr('Could not save the mapping'); AD.render(); return; }
      list.unshift({ id: 'm-' + Date.now(), pid: d.prov.id, login: d.prov.login, uid: d.member });
      AD.ui.dialog = null;
      AD.toast('ok', `Mapped @${d.prov.login} to ${memberName(slug, d.member)}.`);
      AD.render();
      const b = AD.$('#pu-add-btn'); if (b) b.focus();
    }, 700);
  };
  AD.acts['pu-rm-open'] = (el) => {
    const { slug, c } = cur();
    const m = mappings(slug, c).find((x) => x.id === el.dataset.id);
    if (!m) return;
    AD.ui.dialog = { type: 'purm', id: m.id, login: m.login, busy: false, err: null };
    AD.render();
    const b = AD.$('#pu-cancel'); if (b) b.focus();
  };
  AD.acts['pu-rm-save'] = () => {
    const { slug, c } = cur(); const d = AD.ui.dialog;
    if (d.busy) return;
    d.busy = true; d.err = null; U().busyId = d.id; AD.render();
    setTimeout(() => {
      if (AD.ui.dialog !== d) return;
      d.busy = false; U().busyId = null;
      const f = AD.takeFail();
      if (f === '403') { U().forbidden = true; AD.ui.dialog = null; AD.render(); return; }
      if (f && f !== '404') { d.err = reqErr('Could not remove the mapping'); AD.render(); return; }
      // 404: the row is already gone; the dialog closes and the list refetches, no error.
      const list = mappings(slug, c);
      const i = list.findIndex((x) => x.id === d.id);
      if (i >= 0) list.splice(i, 1);
      AD.ui.dialog = null;
      if (!f) AD.toast('ok', `Removed the mapping for @${d.login}.`);
      AD.render();
    }, 600);
  };
  window.addEventListener('hashchange', () => { AD.ui.pu = null; });
  // ArrowUp/ArrowDown/Enter in the provider-user box, as in the MemberPicker.
  document.addEventListener('keydown', (e) => {
    const d = AD.ui.dialog;
    if (!d || d.type !== 'pumap' || !e.target || e.target.id !== 'pu' || d.typed || !d.open) return;
    const { slug, c } = cur();
    const res = matches(directory(slug, c), d.q || '');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      d.active = Math.max(0, Math.min(res.length - 1, (d.active || 0) + (e.key === 'ArrowDown' ? 1 : -1)));
      d.focus = 'pu'; AD.render();
    } else if (e.key === 'Enter') {
      const a = res[d.active || 0];
      if (a && !KIND_REASON[a.kind]) { e.preventDefault(); AD.acts['pu-pick']({ dataset: { id: a.id } }); }
    }
  });
})();
