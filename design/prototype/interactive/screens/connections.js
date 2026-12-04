/* Multi-provider projects (docs/superpowers/specs/2026-12-04-multi-provider-projects-design.md, "UI and Storybook").
   Live screens: Settings > Connections (connect, reconnect) and Profile (linked accounts, sign-in methods).
   Built from the OrgConnections* and Profile* boards. Everything is fake data in memory; Reset restores it. */
(function () {
  'use strict';
  const AD = window.AD;
  const esc = AD.esc;
  const I = AD.I;
  const MAIN = AD.MAIN;

  /* ---------- fake data ---------- */
  // Providers: name, monogram mark, the capabilities its plugins offer, and the ways to connect (plugin-declared).
  // kind 'redirect' leaves for the provider and comes back; 'fields' shows a form of declared fields.
  const PROV = {
    github: { name: 'GitHub', mono: 'GH', caps: ['Code', 'Board'], methods: [
      { id: 'app', label: 'Install the GitHub App', desc: 'Agent Desk acts as an app on the repositories you choose. Best for teams.', kind: 'redirect', how: 'GitHub App install' },
      { id: 'token', label: 'Use a personal access token', desc: 'Agent Desk acts as you. Comments and pull requests show your login.', kind: 'fields', how: 'Personal token', fields: [{ id: 'token', label: 'Personal access token', secret: true }] },
    ] },
    gitlab: { name: 'GitLab', mono: 'GL', caps: ['Code', 'Board'], methods: [
      { id: 'oauth', label: 'Sign in with GitLab', desc: 'Agent Desk acts as an application you authorize on GitLab.', kind: 'redirect', how: 'GitLab authorization' },
      { id: 'pat', label: 'Use a personal access token', desc: 'Agent Desk acts as you on your GitLab instance.', kind: 'fields', how: 'Personal token', fields: [{ id: 'url', label: 'Instance URL', type: 'url', ph: 'https://gitlab.example.com' }, { id: 'token', label: 'Personal access token', secret: true }] },
    ] },
    jira: { name: 'Jira', mono: 'JI', caps: ['Board'], methods: [
      { id: 'api', label: 'API token', desc: '', kind: 'fields', how: 'API token', fields: [{ id: 'url', label: 'Site URL', type: 'url', ph: 'https://your-team.atlassian.net' }, { id: 'email', label: 'Email', type: 'email', ph: 'you@example.com' }, { id: 'token', label: 'API token', secret: true }] },
    ] },
    trello: { name: 'Trello', mono: 'TR', caps: ['Board'], methods: [
      { id: 'key', label: 'API key and token', desc: '', kind: 'fields', how: 'API key and token', fields: [{ id: 'key', label: 'API key' }, { id: 'token', label: 'API token', secret: true }] },
    ] },
    sso: { name: 'Acme SSO', mono: 'AS', caps: [] },
  };
  const ACCOUNT = { github: 'harbor-labs', jira: 'harbor-labs.atlassian.net', gitlab: 'harbor-labs', trello: 'Harbor Labs' };
  const NEEDED = { github: '', jira: 'invoicer-api', gitlab: 'invoicer-web', trello: '' }; // projects whose board or repository is on that tool

  const S = () => AD.state.conn || (AD.state.conn = { orgs: {}, linked: {}, methods: {} });
  const conns = (slug) => {
    const s = S();
    if (!s.orgs[slug]) s.orgs[slug] = slug === 'harbor-labs' ? [{ id: 'c1', k: 'github', h: 'ok', by: 'Kim Hale', how: 'GitHub App install' }, { id: 'c2', k: 'jira', h: 'reconnect', by: 'Kim Hale', how: 'API token' }] : [];
    return s.orgs[slug];
  };
  // Linked accounts per person: provider -> list of { id, login, date }. A person may hold several at one provider.
  const linked = (uid) => S().linked[uid] || (S().linked[uid] = { github: [{ id: 'la1', login: uid, date: '3 Nov 2026' }] });
  const accts = (uid, k) => linked(uid)[k] || [];
  // The account the provider's own sign-in offers next: first the one already signed in there (the person's handle),
  // then others. Linking the one already held is refused; there is no product control over the provider's session.
  const offered = (uid, k) => { const i = (S().sess = S().sess || {})[uid + k] || 0; return i === 0 ? uid : i === 1 ? uid + '-work' : i === 2 ? uid + '-oss' : uid + '-' + i; };
  const methods = (uid) => S().methods[uid] || (S().methods[uid] = { github: true, sso: false });

  /* ---------- small pieces ---------- */
  const mark = (k, sm) => `<span class="avatar bot${sm ? ' sm' : ''}" aria-hidden="true">${PROV[k].mono}</span>`;
  const chips = (k) => (PROV[k].caps.length ? `<ul style="display:flex;gap:4px;margin:0;padding:0;list-style:none" aria-label="Capabilities of ${esc(PROV[k].name)}">${PROV[k].caps.map((c) => `<li><span class="lbl">${c}</span></li>`).join('')}</ul>` : '');
  const health = (h) => ({
    ok: `<span class="st st-succeeded">${I.stOk || ''}Working</span>`,
    reconnect: `<span class="st st-idle">${I.stIdle || ''}Needs reconnect</span>`,
  }[h]);
  const card = 'border:1px solid var(--line);border-radius:10px;background:var(--panel)';
  const head = (title, meta) => `<div class="row" style="justify-content:space-between"><div style="display:flex;flex-direction:column;gap:4px"><h1 tabindex="-1">${title}</h1>${meta ? `<span class="muted" style="font-size:13px">${meta}</span>` : ''}</div></div>`;
  const note = () => {
    const n = AD.ui.connNote;
    if (!n) return '';
    return n.tone === 'err'
      ? AD.errBanner({ title: n.text, reqId: n.reqId })
      : `<div class="banner ok" role="status" style="align-items:center"><span class="b-ico">${I.stOk || ''}</span><b class="grow" style="font-weight:600">${esc(n.text)}</b></div>`;
  };
  const warnBanner = (text) => `<div class="banner err" role="alert" style="align-items:center"><span class="b-ico">${I.warn}</span><b class="grow" style="font-weight:600">${esc(text)}</b></div>`;

  /* ---------- Settings > Connections ---------- */
  function connRow(c, canEdit) {
    const P = PROV[c.k];
    const menuId = 'row:' + c.id;
    const busy = AD.ui.busyConn === c.id;
    const msg = c.h === 'reconnect' ? `${P.name} no longer accepts this connection. Reconnect it to keep runs starting.` : '';
    const menu = canEdit && AD.ui.menu === menuId ? `<div class="pop" role="menu" aria-label="Actions for ${esc(P.name)} connection" style="right:12px;top:calc(100% - 4px);width:180px;padding:6px;gap:2px;text-align:left"><button class="btn ghost" role="menuitem" data-act="conn-open" data-id="${c.id}" style="justify-content:flex-start;width:100%;color:var(--text)">Reconnect</button></div>` : '';
    const act = canEdit && c.h === 'reconnect' ? `<button class="btn" data-act="conn-open" data-id="${c.id}"${busy ? ' disabled aria-busy="true"' : ''}>${busy ? 'Connecting…' : 'Reconnect'}</button>` : '';
    const dots = canEdit ? `<button class="btn ghost iconbtn" data-act="rowmenu" data-id="${c.id}" aria-label="Actions for ${esc(P.name)} connection" aria-haspopup="menu" aria-expanded="${AD.ui.menu === menuId}">${I.dots}</button>` : '';
    return `<li style="${card};padding:14px 16px;display:flex;flex-wrap:wrap;gap:12px 14px;align-items:center;position:relative"${busy ? ' aria-busy="true"' : ''}>${mark(c.k)}<div class="grow" style="display:flex;flex-direction:column;gap:4px;min-width:200px;flex:1 1 240px"><div class="row" style="gap:10px;flex-wrap:wrap"><b style="font-weight:600;font-size:15px">${esc(P.name)}</b><span class="mono muted">${esc(ACCOUNT[c.k])}</span>${chips(c.k)}</div><span class="faint" style="font-size:12.5px">${esc(c.how)}, connected by ${esc(c.by)}</span>${msg ? `<span style="font-size:13px;color:var(--idle)">${esc(msg)}</span>` : ''}</div>${health(c.h)}${act}${dots}${menu}</li>`;
  }
  function availCard(k, canEdit) {
    const pending = AD.ui.dialog && AD.ui.dialog.type === 'conn' && AD.ui.dialog.k === k && AD.ui.dialog.busy && !AD.ui.dialog.id;
    return `<li style="${card};padding:14px 16px;display:flex;flex-direction:column;gap:12px"><div class="row" style="gap:10px">${mark(k)}<b style="font-weight:600;font-size:15px">${esc(PROV[k].name)}</b></div>${chips(k)}${canEdit ? `<button class="btn" style="align-self:flex-start" data-act="conn-open" data-k="${k}"${pending ? ' disabled aria-busy="true"' : ''}>${pending ? 'Connecting…' : 'Connect'}</button>` : ''}</li>`;
  }
  const sec = (id, h, inner) => `<section aria-labelledby="${id}" style="display:flex;flex-direction:column;gap:12px"><h2 id="${id}">${h}</h2>${inner}</section>`;

  function connDialog(ctx) {
    const d = AD.ui.dialog;
    const P = PROV[d.k];
    const dis = d.busy ? ' disabled' : '';
    const title = (d.id ? 'Reconnect ' : 'Connect ') + P.name;
    if (d.step === 'method') {
      const cards = P.methods.map((m) => `<div class="radio-card${d.method === m.id ? ' on' : ''}" role="radio" aria-checked="${d.method === m.id}" tabindex="${d.method === m.id ? 0 : -1}" data-act="conn-method" data-m="${m.id}" data-live style="cursor:pointer"><span class="rdot"></span><div style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:500">${esc(m.label)}</b><span class="muted" style="font-size:13px">${esc(m.desc)}</span></div></div>`).join('');
      return AD.dialog({ label: title, w: 520, body: `<h2 style="font-size:18px">${esc(title)}</h2><div class="field"><span class="flabel" id="cm">How should Agent Desk connect?</span><div role="radiogroup" aria-labelledby="cm" style="display:flex;flex-direction:column;gap:8px">${cards}</div></div>`, foot: `<button class="btn ghost" data-act="dialog-close">Cancel</button><button class="btn primary" data-act="conn-next">Continue</button>` });
    }
    const m = P.methods.find((x) => x.id === d.method);
    const err = d.err ? AD.errBanner(d.err) : '';
    let body;
    if (m.kind === 'redirect') {
      body = `<p class="muted" style="font-size:13.5px">You will go to ${esc(P.name)} to approve access, then come back here.</p>`;
    } else {
      body = m.fields.map((f) => {
        const e = (d.errors || {})[f.id];
        const val = f.secret ? '' : (d['f_' + f.id] || '');
        return `<div class="field"><label for="cf-${f.id}">${esc(f.label)}</label><input id="cf-${f.id}" class="input${e ? ' bad' : ''}"${f.secret ? ' type="password" autocomplete="off"' : ''} value="${esc(val)}" placeholder="${esc(f.ph || '')}" data-dlg="f_${f.id}"${e ? ` aria-invalid="true" aria-describedby="cf-${f.id}e"` : ''}${d.busy ? ' readonly' : ''}>${f.secret ? '<span class="help">Stored encrypted. It is never shown again.</span>' : ''}${e ? `<span id="cf-${f.id}e" class="ferr" role="alert">${esc(e)}</span>` : ''}</div>`;
      }).join('');
    }
    const back = P.methods.length > 1 && !d.id ? `<button class="btn ghost" data-act="conn-back"${dis}>Back</button>` : '';
    return AD.dialog({ label: title, w: 520, body: `<h2 style="font-size:18px">${esc(title)}</h2>${err}${body}`, foot: `${back}<button class="btn ghost" data-act="dialog-close"${dis}>Cancel</button><button class="btn primary" data-act="conn-save"${d.busy ? ' disabled aria-busy="true"' : ''}>${d.busy ? (m.kind === 'redirect' ? 'Opening ' + esc(P.name) + '…' : 'Connecting…') : m.kind === 'redirect' ? 'Continue to ' + esc(P.name) : 'Connect'}</button>` });
  }

  AD.acts['conn-open'] = (el) => {
    const slug = AD.cur.params.org;
    const c = el.dataset.id ? conns(slug).find((x) => x.id === el.dataset.id) : null;
    const k = c ? c.k : el.dataset.k;
    const P = PROV[k];
    AD.ui.menu = null; AD.ui.connNote = null;
    AD.ui.dialog = { type: 'conn', k, id: c ? c.id : null, step: P.methods.length > 1 && !c ? 'method' : 'fields', method: P.methods[0].id, errors: {}, err: null, busy: false };
    AD.render();
  };
  AD.acts['conn-method'] = (el) => { if (AD.ui.dialog.busy) return; AD.ui.dialog.method = el.dataset.m; AD.render(); };
  AD.acts['conn-next'] = () => { AD.ui.dialog.step = 'fields'; AD.render(); };
  AD.acts['conn-back'] = () => { AD.ui.dialog.step = 'method'; AD.ui.dialog.errors = {}; AD.ui.dialog.err = null; AD.render(); };
  AD.acts['conn-save'] = () => {
    const d = AD.ui.dialog; const slug = AD.cur.params.org;
    if (d.busy) return;
    const P = PROV[d.k]; const m = P.methods.find((x) => x.id === d.method);
    d.errors = {}; d.err = null;
    if (m.kind === 'fields') {
      m.fields.forEach((f) => {
        const v = String(d['f_' + f.id] || '').trim();
        if (!v) d.errors[f.id] = 'Enter a value for ' + f.label + '.';
        else if (f.type === 'url' && !/^https?:\/\/[^\s/]+\.[^\s/]+/.test(v)) d.errors[f.id] = 'Enter a full URL, like ' + (f.ph || 'https://example.com') + '.';
        else if (f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) d.errors[f.id] = 'Enter an email address.';
      });
      if (Object.keys(d.errors).length) { AD.render(); return; }
    }
    d.busy = true; AD.render();
    setTimeout(() => {
      const f = AD.takeFail();
      d.busy = false;
      if (f) {
        const e = { title: 'Could not connect to ' + P.name, reqId: AD.reqId() };
        if (m.kind === 'redirect') { AD.ui.dialog = null; AD.ui.connNote = { tone: 'err', text: e.title, reqId: e.reqId }; } else { d.err = e; AD.render(); return; }
        AD.render(); return;
      }
      const list = conns(slug);
      const u = AD.user();
      const existing = d.id ? list.find((x) => x.id === d.id) : null;
      if (existing) { existing.h = 'ok'; existing.how = m.how; } else list.push({ id: 'c' + Date.now(), k: d.k, h: 'ok', by: u.name, how: m.how });
      AD.ui.dialog = null;
      AD.ui.connNote = { tone: 'ok', text: P.name + (existing ? ' reconnected.' : ' connected.') };
      AD.render();
      const h = AD.$('#stage h1'); if (h) h.focus(); // a redirect return focuses the heading; the banner announces the result
    }, 700);
  };

  AD.screens['settings.connections'] = {
    title: 'Settings, Connections',
    snaps: () => AD.snapGroup(AD.boardNames(/^OrgConnections/)),
    render(ctx) {
      if (ctx.scen !== 'live' && AD.B[ctx.scen]) return AD.boardOut(ctx.scen);
      if (!ctx.perm.connections) return AD.settingsForbidden(ctx, 'connections');
      const intro = 'Tools this organization works with. A project picks one repository and one board from them.';
      const emptyMain = `<main style="${MAIN}">${head('Connections', intro)}${sec('c1', 'Connected', `<div style="${card};padding:32px 16px;display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center"><h3>No tools connected yet</h3><p class="muted" style="font-size:13.5px;max-width:52ch">Connect a tool below. Projects pick their repository and board from the tools you connect.</p></div>`)}</main>`;
      const std = AD.settingsStd(ctx, 'connections', { empty: emptyMain });
      if (std) return std;
      const canEdit = ctx.perm.connectionsCreate;
      const list = conns(ctx.orgSlug);
      const free = Object.keys(PROV).filter((k) => k !== 'sso' && !list.some((c) => c.k === k));
      const connected = list.length
        ? `<ul style="list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px">${list.map((c) => connRow(c, canEdit)).join('')}</ul>`
        : `<div style="${card};padding:32px 16px;display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center"><h3>No tools connected yet</h3></div>`;
      const available = free.length
        ? `<ul style="list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px">${free.map((k) => availCard(k, canEdit)).join('')}</ul>`
        : '<p class="muted" style="font-size:13.5px">Every available tool is connected.</p>';
      const main = `<main style="${MAIN}">${head('Connections', intro)}${note()}${sec('c1', 'Connected', connected)}${sec('c2', 'Available tools', available)}</main>`;
      const d = AD.ui.dialog;
      return AD.settingsOut(ctx, 'connections', main, d && d.type === 'conn' ? connDialog(ctx) : '');
    },
  };

  /* ---------- Profile ---------- */
  const confirmDialog = (d) => {
    const P = PROV[d.k];
    const unlink = d.type === 'unlink';
    const title = unlink ? `Unlink @${d.login}?` : `Remove ${P.name} as a way to sign in?`;
    const text = unlink ? `Commands you comment as @${esc(d.login)} on ${esc(P.name)} stop starting runs. Your other ${esc(P.name)} accounts keep working.` : `You will no longer be able to sign in with ${esc(P.name)}.`;
    const err = d.err ? AD.errBanner(d.err) : '';
    return AD.dialog({ label: title, w: 480, body: `<h2 style="font-size:18px">${esc(title)}</h2>${err}<p class="muted" style="font-size:13.5px">${text}</p>`, foot: `<button class="btn ghost" data-act="dialog-close"${d.busy ? ' disabled' : ''}>Cancel</button><button class="btn solid-danger" data-act="${unlink ? 'unlink-save' : 'method-remove-save'}"${d.busy ? ' disabled aria-busy="true"' : ''}>${d.busy ? (unlink ? 'Unlinking…' : 'Removing…') : unlink ? 'Unlink' : 'Remove'}</button>` });
  };
  AD.acts['link-start'] = (el) => {
    const k = el.dataset.k; if (AD.ui.profBusy) return;
    AD.ui.profNote = null; AD.ui.profBusy = { k, kind: 'link' }; AD.render();
    setTimeout(() => {
      const f = AD.takeFail();
      const uid = AD.state.uid;
      AD.ui.profBusy = null;
      const login = offered(uid, k);
      S().sess[uid + k] = (S().sess[uid + k] || 0) + 1;
      if (f) AD.ui.profNote = { tone: 'err', text: `That ${PROV[k].name} account is already linked to another Agent Desk user.` };
      else if (accts(uid, k).some((a) => a.login === login)) AD.ui.profNote = { tone: 'err', text: `@${login} is already linked to you.` };
      else { (linked(uid)[k] = accts(uid, k).concat([{ id: 'la' + Date.now(), login, date: '4 Dec 2026' }])); AD.ui.profNote = { tone: 'ok', text: 'Linked @' + login }; }
      AD.render();
      const h = AD.$('#stage h1'); if (h) h.focus();
    }, 700);
  };
  AD.acts['unlink-open'] = (el) => { AD.ui.profNote = null; AD.ui.dialog = { type: 'unlink', k: el.dataset.k, id: el.dataset.id, login: el.dataset.login, busy: false, err: null }; AD.render(); };
  AD.acts['unlink-save'] = () => {
    const d = AD.ui.dialog; if (d.busy) return;
    d.busy = true; d.err = null; AD.render();
    setTimeout(() => {
      const f = AD.takeFail(); d.busy = false;
      if (f) { d.err = { title: 'Could not unlink ' + PROV[d.k].name, reqId: AD.reqId() }; AD.render(); return; }
      const uid = AD.state.uid;
      linked(uid)[d.k] = accts(uid, d.k).filter((a) => a.id !== d.id);
      AD.ui.dialog = null; AD.toast('ok', '@' + d.login + ' unlinked'); AD.render();
    }, 600);
  };
  AD.acts['method-add'] = (el) => {
    const k = el.dataset.k; if (AD.ui.profBusy) return;
    AD.ui.profNote = null; AD.ui.profBusy = { k, kind: 'add' }; AD.render();
    setTimeout(() => {
      const f = AD.takeFail(); AD.ui.profBusy = null;
      if (f) AD.ui.profNote = { tone: 'err', text: 'Could not add ' + PROV[k].name, reqId: AD.reqId() };
      else { methods(AD.state.uid)[k] = true; AD.ui.profNote = { tone: 'ok', text: PROV[k].name + ' added as a way to sign in.' }; }
      AD.render();
      const h = AD.$('#stage h1'); if (h) h.focus();
    }, 700);
  };
  AD.acts['method-remove-open'] = (el) => { AD.ui.profNote = null; AD.ui.dialog = { type: 'rmmethod', k: el.dataset.k, busy: false, err: null }; AD.render(); };
  AD.acts['method-remove-save'] = () => {
    const d = AD.ui.dialog; if (d.busy) return;
    d.busy = true; d.err = null; AD.render();
    setTimeout(() => {
      const f = AD.takeFail(); d.busy = false;
      if (f) { AD.ui.dialog = null; AD.ui.profNote = { tone: 'err', text: 'Could not remove ' + PROV[d.k].name, reqId: AD.reqId() }; AD.render(); return; }
      methods(AD.state.uid)[d.k] = false; AD.ui.dialog = null; AD.toast('ok', PROV[d.k].name + ' removed'); AD.render();
    }, 600);
  };

  const HINT = (n) => `Sign out of ${n} first, or pick another account there, to link a different one.`;
  // One card per provider: its linked accounts (each with its own Unlink), then "Link another" (or "Link" when empty).
  function linkGroup(k, uid) {
    const list = accts(uid, k);
    const P = PROV[k];
    const busy = AD.ui.profBusy && AD.ui.profBusy.k === k && AD.ui.profBusy.kind === 'link';
    const rows = list.map((a) => `<li style="padding:12px 16px;border-top:1px solid var(--line);display:flex;gap:14px;align-items:center"><div class="grow" style="display:flex;flex-direction:column;gap:3px;min-width:0"><span class="mono" style="font-size:12.5px">@${esc(a.login)}</span><span class="faint" style="font-size:12.5px">Linked ${esc(a.date)}</span></div><button class="btn" data-act="unlink-open" data-k="${k}" data-id="${esc(a.id)}" data-login="${esc(a.login)}" aria-label="Unlink @${esc(a.login)} (${esc(P.name)})">Unlink</button></li>`).join('');
    const empty = list.length ? '' : `<div style="padding:0 16px 14px;display:flex;flex-direction:column;gap:3px"><span class="muted" style="font-size:13px">Not linked</span>${NEEDED[k] ? `<span class="faint" style="font-size:12.5px">Needed by ${esc(NEEDED[k])}</span>` : ''}</div>`;
    const label = busy ? 'Linking…' : list.length ? `Link another ${esc(P.name)} account` : 'Link';
    return `<li><section aria-labelledby="g-${k}" style="${card};overflow:hidden"><div style="padding:14px 16px;display:flex;gap:14px;align-items:center">${mark(k)}<h3 id="g-${k}" class="grow" style="font-size:15px;font-weight:600">${esc(P.name)}</h3></div>${list.length ? `<ul style="list-style:none;margin:0;padding:0">${rows}</ul>` : empty}<div style="padding:12px 16px;border-top:1px solid var(--line);display:flex;flex-direction:column;align-items:flex-start;gap:6px"><button class="btn" data-act="link-start" data-k="${k}"${busy ? ' disabled aria-busy="true"' : ''}>${label}</button>${list.length ? `<span class="note" style="max-width:60ch">${HINT(esc(P.name))}</span>` : ''}</div></section></li>`;
  }
  function methodRow(k, uid) {
    const m = methods(uid);
    const added = m[k];
    const only = Object.keys(m).filter((x) => m[x]).length <= 1;
    const busy = AD.ui.profBusy && AD.ui.profBusy.k === k && AD.ui.profBusy.kind === 'add';
    const btn = added ? `<button class="btn" data-act="method-remove-open" data-k="${k}"${only ? ' disabled aria-describedby="lastm"' : ''}>Remove</button>` : `<button class="btn" data-act="method-add" data-k="${k}"${busy ? ' disabled aria-busy="true"' : ''}>${busy ? 'Adding…' : 'Add'}</button>`;
    return `<li style="${card};padding:12px 16px;display:flex;gap:14px;align-items:center">${mark(k)}<b class="grow" style="font-weight:600">${esc(PROV[k].name)}</b>${added ? `<span class="st st-succeeded">${I.stOk || ''}Added</span>` : '<span class="muted" style="font-size:13px">Not added</span>'}${btn}</li>`;
  }

  AD.screens.profile = {
    title: 'Profile',
    snaps: () => AD.snapGroup(AD.boardNames(/^Profile/)),
    render(ctx) {
      const s = ctx.scen;
      if (s !== 'live' && AD.B[s]) return AD.boardOut(s);
      if (s === 'loading') return AD.boardOut('ProfileLoading');
      if (s === 'error') return AD.boardOut('ProfileError');
      if (s === 'crash') return AD.boardOut('RouteError');
      const uid = ctx.uid;
      const providers = Array.from(new Set(AD.userOrgs(uid).flatMap((o) => conns(o.slug).map((c) => c.k)).concat(Object.keys(linked(uid)).filter((k) => accts(uid, k).length))))
        .filter((k) => PROV[k]).sort();
      const links = providers.length && s !== 'empty'
        ? `<ul style="list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:12px">${providers.map((k) => linkGroup(k, uid)).join('')}</ul>`
        : `<div style="${card};padding:28px 16px;display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center"><h3>Nothing to link yet</h3><p class="muted" style="font-size:13.5px;max-width:48ch">None of the tools connected in your organizations needs a linked account.</p></div>`;
      const m = methods(uid);
      const only = Object.keys(m).filter((x) => m[x]).length <= 1;
      const body = `${note2()}<section aria-labelledby="p1" style="display:flex;flex-direction:column;gap:12px"><h2 id="p1">Linked accounts</h2><p class="muted" style="font-size:13.5px">Link your accounts at the tools your projects use, so a command you comment starts a run as you. You can link more than one account per tool.</p>${links}</section>
<section aria-labelledby="p2" style="display:flex;flex-direction:column;gap:12px"><h2 id="p2">Sign-in methods</h2><ul style="list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px">${['github', 'sso'].map((k) => methodRow(k, uid)).join('')}</ul>${only ? '<p id="lastm" class="note">You need at least one way to sign in.</p>' : ''}</section>`;
      const d = AD.ui.dialog;
      const overlay = d && (d.type === 'unlink' || d.type === 'rmmethod') ? confirmDialog(d) : '';
      return { header: 'global', h: 900, title: 'Profile', html: `<main style="${MAIN}">${head('Profile')}<div class="s-narrow">${body}</div></main>${overlay}` };
    },
  };
  function note2() {
    const n = AD.ui.profNote;
    if (!n) return '';
    return n.tone === 'err' ? AD.errBanner({ title: n.text, reqId: n.reqId }) : `<div class="banner ok" role="status" style="align-items:center"><span class="b-ico">${I.stOk || ''}</span><b class="grow" style="font-weight:600">${esc(n.text)}</b></div>`;
  }
  // A new page starts without the last page's banner.
  window.addEventListener('hashchange', () => { AD.ui.connNote = null; AD.ui.profNote = null; });
})();
