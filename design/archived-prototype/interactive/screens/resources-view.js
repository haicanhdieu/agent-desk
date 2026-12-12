/* Hierarchical resource allocation (docs/superpowers/specs/2026-12-01-hierarchical-resource-allocation-design.md): the markup of
   the Capacity page (/platform/capacity), the org Resources tab (/o/<org>/settings/resources), the runner size on the project Limits
   tab and on setup step 2, and the "waiting for capacity" reasons. One source for the live screens (screens/resources.js) and for the
   boards PlatformCapacity*, OrgResources*, DeskAgentLimits*Runner*, Setup2AgentCodexRunner*, RunsWaiting, RunQueued* (the boards were
   written out from these functions). No DOM here: strings only, tokens and classes of the boards only, units are cores and GB. */
(function (root) {
  'use strict';
  const R = {};
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  R.esc = esc;
  const ic = (w, d) => `<svg aria-hidden="true" width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const IC = {
    warn: ic(18, '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>'),
    info: ic(18, '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'),
    ok: ic(18, '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5 11 15l4.5-5.5"/>'),
    retry: ic(14, '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>'),
    x: ic(14, '<path d="M6 6l12 12M18 6 6 18"/>'),
    queued: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
    fail: '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="#1E0E0C" stroke-width="1.8" stroke-linecap="round"/></svg>',
    sliders: ic(15, '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>'),
    gauge: ic(15, '<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l4-5"/>'),
  };
  R.IC = IC;

  /* Extra rules the boards need (the ResourceMeter and the allocation table). Only tokens. */
  R.css = `

.res-bar{position:relative;margin-top:18px;min-width:40px}
.res-bar.sm{margin-top:0}
.res-meter{display:flex;height:22px;border-radius:5px;border:1.5px solid var(--line);background:var(--raised);overflow:hidden}
.res-meter i{display:block;height:100%}
.res-meter .in{background:var(--run)}
.res-meter .bor{background:repeating-linear-gradient(45deg,var(--late) 0 5px,transparent 5px 8px);box-shadow:inset 0 0 0 1.5px var(--late)}
.res-meter .ovr{background:var(--fail)}
.res-bar.sm .res-meter{height:12px;border-width:1px;border-radius:4px}
.res-mark{position:absolute;top:-4px;bottom:-4px;width:2px;margin-left:-1px;background:var(--text);border-radius:1px}
.res-bar.sm .res-mark{top:-3px;bottom:-3px}
.res-gl{position:absolute;top:-18px;font-size:12px;white-space:nowrap;transform:translateX(-50%);color:var(--text)}
.res-gl.end{transform:translateX(-100%)}
.res-legend{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:12px;color:var(--muted)}
.res-legend span{display:inline-flex;align-items:center;gap:6px}
.res-legend i{display:inline-block;width:22px;height:12px;border-radius:3px;box-sizing:border-box}
.res-legend .sw-in{background:var(--run)}
.res-legend .sw-bor{background:repeating-linear-gradient(45deg,var(--late) 0 5px,transparent 5px 8px);box-shadow:inset 0 0 0 1.5px var(--late)}
.res-legend .sw-av{background:var(--raised);border:1.5px solid var(--line)}
.res-legend .mk{width:2px;height:14px;border-radius:1px;background:var(--text)}
.res-line{display:grid;grid-template-columns:72px minmax(0,1fr) 170px;gap:16px;align-items:center}
.res-line .nm{font-size:13px;color:var(--muted);font-weight:500}
.res-line .vl{display:flex;flex-direction:column;gap:1px;font-variant-numeric:tabular-nums}
.res-line .vl b{font-weight:600;font-size:14px;white-space:nowrap}
.res-line .vl span{font-size:12px;color:var(--muted);white-space:nowrap}
.res-inl{display:flex;align-items:center;gap:8px}
.res-inl .res-bar{flex:1}
.res-inl>span{font-size:12px;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums;flex:0 0 auto}
.res-card{border:1px solid var(--line);border-radius:8px;background:var(--panel);padding:16px 18px;display:flex;flex-direction:column;gap:14px}
.res-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:28px}
.res-col{display:flex;flex-direction:column;gap:10px;min-width:0}
.res-figs{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
.res-fig{display:flex;flex-direction:column;gap:2px;min-width:0}
.res-fig b{font-weight:600;font-size:15px;font-variant-numeric:tabular-nums;white-space:nowrap}
.res-fig span{font-size:12px;color:var(--muted)}
.res-tbl th.g,.res-tbl td.g{text-align:right}
.res-tbl .input{width:76px;text-align:right;display:inline-block}
.res-tbl td{vertical-align:top}
.res-tbl th{vertical-align:bottom}
.res-tbl td .ferr{display:block;margin-top:4px;text-align:left;white-space:normal;font-size:12px}
.res-tbl tr.haserr td{border-bottom:0}
.res-tbl tr.chg td:first-child{box-shadow:inset 3px 0 0 var(--accent)}
.res-tbl .cell-name{display:flex;flex-direction:column;gap:4px;min-width:0}
.res-tbl .cell-meter{display:flex;flex-direction:column;gap:6px;min-width:0}
.res-tbl .cell-meter span{font-size:12px;color:var(--muted);white-space:nowrap}
.res-foot{flex:0 0 auto;border-top:1px solid var(--line);background:var(--bg);padding:12px 32px;display:flex;align-items:center;gap:12px}
.res-sk{display:block;border-radius:6px;background:var(--raised)}
.res-ro{font-variant-numeric:tabular-nums;font-family:var(--mono);font-size:12.5px}
.res-runs{display:flex;align-items:baseline;gap:8px}
.res-runs b{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}
.res-toast{position:absolute;left:16px;bottom:72px;width:360px;box-shadow:0 14px 40px rgba(0,0,0,.55);align-items:center;z-index:5}
.res-diff{display:grid;grid-template-columns:minmax(0,1.2fr) repeat(4,minmax(0,1fr));gap:6px 12px;font-size:13px;align-items:baseline}
.res-diff .h{color:var(--muted);font-size:12px}
.res-diff .a{color:var(--muted);text-decoration:line-through;margin-right:6px}
.res-why{font-size:12.5px;color:var(--muted)}
`;

  /* ---------- numbers ---------- */
  const fmt = (n) => (n == null || isNaN(n) ? '-' : String(Math.round(n * 1000) / 1000));
  R.fmt = fmt;
  const U = { cpu: 'CPU', mem: 'GB' };
  R.U = U;
  const unitOf = (d) => U[d];
  /* acct: guaranteed g, maximum max, reserved res. borrowed = reserved above guaranteed; available = max - reserved (0 when over). */
  R.acct = (g, max, res) => ({ g, max, res, bor: Math.max(0, res - g), avail: Math.max(0, max - res), over: res > max });
  /* runs at once: the lower of floor(max / size) for CPU and memory. null when no size. */
  R.runsAtOnce = (maxCpu, maxMem, sizeCpu, sizeMem) => (sizeCpu > 0 && sizeMem > 0 ? Math.min(Math.floor(maxCpu / sizeCpu + 1e-9), Math.floor(maxMem / sizeMem + 1e-9)) : null);

  /* ---------- small parts ---------- */
  const L = (o, attrs) => (o && o.live ? ' ' + attrs : '');
  const banner = (tone, ico, title, detail, extra, role) => `<div class="banner ${tone}" role="${role || (tone === 'err' ? 'alert' : 'status')}" style="align-items:center"><span class="b-ico">${ico}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600">${esc(title)}</b>${detail ? `<span class="muted" style="font-size:13px">${esc(detail)}</span>` : ''}</div>${extra || ''}</div>`;
  R.banner = banner;
  const retryBtn = (o) => `<button class="btn"${L(o, 'data-act="res-retry"')}>${IC.retry}Retry</button>`;
  const skel = (w, h) => `<span aria-hidden="true" class="res-sk" style="width:${w};height:${h}"></span>`;
  R.errBanner = (o) => `<div class="banner err" role="alert" style="align-items:center"><span class="b-ico">${IC.warn}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600">Internal server error</b><span style="font-size:12px" class="muted">Request ID: <code class="mono" style="color:var(--text);font-size:12px">req_01JDA2C8R5HN</code></span></div>${retryBtn(o)}</div>`;
  R.txt = {
    platformUnsetPage: 'Platform capacity is not set. Set it in the environment before giving any organization a guarantee.',
    platformUnsetTenant: 'Platform capacity is not set. Runs wait until the operator sets it.',
    over: 'Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes that do not raise any guarantee.',
    noOrgLimits: 'No limits set yet. Runs in this organization wait until a platform admin sets its limits.',
    applies: 'Applies to new runs. Running runs keep their reservation.',
    basis: 'Based on reserved size, not live usage.',
    stale: 'Another admin changed these limits. Reload to see them. Your entries are kept until you reload.',
  };

  /* ---------- ResourceMeter ---------- */
  /* a = R.acct(...); dim 'cpu' | 'mem'; o {sm, label}. Bar scale 0..Maximum; marker at Guaranteed; fill = within guarantee + borrowed. */
  R.meter = function (a, dim, o) {
    o = o || {};
    const u = unitOf(dim);
    const name = dim === 'cpu' ? 'CPU' : 'Memory';
    const max = a.max > 0 ? a.max : Math.max(a.res, 1);
    const pct = (n) => Math.max(0, Math.min(100, (n / max) * 100));
    const inside = Math.min(a.res, a.g);
    const text = `${name}: ${fmt(a.res)} of ${fmt(a.max)} ${u} reserved, ${fmt(a.bor)} ${u} borrowed, ${fmt(a.avail)} ${u} available, ${fmt(a.g)} ${u} guaranteed`;
    const segs = a.over
      ? `<i class="ovr" style="width:100%"></i>`
      : `<i class="in" style="width:${pct(inside)}%"></i><i class="bor" style="width:${pct(a.res - inside)}%"></i>`;
    const gp = pct(a.g);
    const mark = a.g > 0 ? `<span class="res-mark" style="left:${gp}%" aria-hidden="true"></span>` : '';
    const lab = a.g > 0 && !o.sm ? `<span class="res-gl${gp > 85 ? ' end' : ''}" style="left:${gp}%" aria-hidden="true">Guaranteed ${fmt(a.g)}</span>` : '';
    return `<div class="res-bar${o.sm ? ' sm' : ''}" role="meter" aria-label="${esc(text)}" aria-valuemin="0" aria-valuemax="${fmt(a.max)}" aria-valuenow="${fmt(a.res)}" aria-valuetext="${esc(text)}">${lab}<div class="res-meter">${segs}</div>${mark}</div>`;
  };
  R.legend = () => '<div class="res-legend" aria-label="Legend"><span><i class="sw-in"></i>Within guarantee</span><span><i class="sw-bor"></i>Borrowed</span><span><i class="sw-av"></i>Available</span><span><i class="mk"></i>Guaranteed</span></div>';

  /* ---------- ResourceSummary: the card at the top of the Capacity page and the Resources tab ---------- */
  /* s: {state: 'default'|'loading'|'error'|'empty', title, cpu: acct|null, mem: acct|null, maxLabel, noMax: bool (platform total unset), none: bool (no limits set), over: bool} */
  R.summary = function (s, o) {
    const head = `<div class="row" style="justify-content:space-between;gap:12px"><h2 style="font-size:15px">${esc(s.title)}</h2></div>`;
    if (s.state === 'loading') {
      return `<section class="res-card" aria-busy="true" aria-label="${esc(s.title)}, loading" role="status">${head}${[1, 2].map(() => `<div class="res-line"><span>${skel('50px', '14px')}</span>${skel('100%', '22px')}${skel('120px', '30px')}</div>`).join('')}</section>`;
    }
    if (s.state === 'error') {
      return `<section class="res-card" aria-label="${esc(s.title)}">${head}${R.errBanner(o)}</section>`;
    }
    const line = (dim, a) => {
      const name = dim === 'cpu' ? 'CPU' : 'Memory';
      const u = unitOf(dim);
      const bar = s.noMax ? `<div class="res-bar" role="img" aria-label="${name}: platform capacity is not set"><div class="res-meter"></div></div>` : R.meter(a, dim);
      const main = s.noMax ? 'Not set' : `${fmt(a.res)} of ${fmt(a.max)} ${u}`;
      const sub = s.noMax ? '' : `${fmt(a.bor)} borrowed, ${fmt(a.avail)} free`;
      return `<div class="res-line"><span class="nm">${name}</span>${bar}<div class="vl"><b>${esc(main)}</b><span>${esc(sub)}</span></div></div>`;
    };
    const none = s.none ? `<p class="muted" style="font-size:13px">No limits set yet.</p>` : '';
    return `<section class="res-card" aria-label="${esc(s.title)}">${head}${none}${line('cpu', s.cpu)}${line('mem', s.mem)}${R.legend()}</section>`;
  };

  /* ---------- AllocationTable: one row per org (Capacity page) or per project (Resources tab) ---------- */
  /* t: {first: 'Organization'|'Project', rows:[row], readOnly, disabled, saving}
     row: {id, name, sub, tag, cpu:{g,m,res}, mem:{g,m,res}, v:{cpuG,cpuM,memG,memM} (strings shown in inputs), err:{cpuG,...}, changed, ro}
     The meter of a row uses the saved numbers (cpu/mem); the inputs show the staged ones. */
    R.table = function (t, o) {
    const dis = t.disabled || t.saving;
    const num = (x) => Number(x) || 0;
    const widest = (k) => Math.max(0.25, ...t.rows.map((r) => num(r.v[k])));
    const ceil = { cpu: (t.ceil && t.ceil.cpu) || widest('cpuM'), mem: (t.ceil && t.ceil.mem) || widest('memM') };
    const slider = (r, d) => {
      const cpu = d === 'cpu';
      const gk = cpu ? 'cpuG' : 'memG', mk = cpu ? 'cpuM' : 'memM';
      const title = cpu ? 'CPU' : 'Memory', u = cpu ? 'cores' : 'GB', step = cpu ? 0.25 : 0.5;
      const a = r[d];
      const g = num(r.v[gk]), m = num(r.v[mk]);
      const top = Math.max(ceil[d], g, m, step);
      const pc = (x) => Math.min(100, Math.max(0, (x / top) * 100));
      const ro = t.readOnly || r.ro;
      const errs = [gk, mk].map((k) => [k, r.err && r.err[k]]).filter((e) => e[1]);
      const input = (k, kind, val) => {
        const id = `r-${r.id}-${k}`;
        const err = r.err && r.err[k];
        return `<input id="${id}" type="range" class="res-rng ${kind}" min="0" max="${fmt(top)}" step="${step}" value="${esc(val)}" style="z-index:${(kind === 'g') === g * 2 >= top ? 2 : 1}" aria-label="${esc(r.name)} ${kind === 'g' ? 'Guaranteed' : 'Maximum'} ${title} (${u})" aria-valuetext="${fmt(num(val))} ${u}"${err ? ` aria-invalid="true" aria-describedby="${id}e"` : ''}${dis ? ' disabled' : ''}${L(o, `data-on="res" data-row="${esc(r.id)}" data-f="${k}"`)}>`;
      };
      const dots = ro ? `<span class="res-dot sol" style="left:${pc(g)}%" aria-hidden="true"></span><span class="res-dot ring" style="left:${pc(m)}%" aria-hidden="true"></span>` : '';
      const track = `<div class="res-trk"><div class="res-inset"><div class="res-rail"></div><div class="res-span" style="left:${pc(g)}%;width:${pc(Math.max(0, m - g))}%"></div>${dots}</div>${ro ? '' : input(gk, 'g', r.v[gk]) + input(mk, 'm', r.v[mk])}</div>`;
      const vals = `<div class="res-vals"><span>Guaranteed ${esc(fmt(g))} ${u}</span><span>Maximum ${esc(fmt(m))} ${u}</span></div>`;
      let usage = '', cap = 'Usage unavailable';
      if (a) {
        const ac = R.acct(a.g, a.m, a.res);
        const run = Math.max(0, ac.res - ac.bor);
        usage = `<div class="res-use-in" aria-hidden="true"><div class="res-use"><i class="r" style="width:${pc(run)}%"></i><i class="b" style="width:${pc(ac.bor)}%"></i></div></div>`;
        cap = `Running now ${fmt(run)} · Borrowed ${fmt(ac.bor)}`;
      }
      const errHtml = errs.map(([k, e]) => `<span id="r-${r.id}-${k}e" class="ferr" role="alert"><b style="font-weight:600">${esc(r.name)}, ${esc(k.endsWith('G') ? 'guaranteed' : 'maximum')}:</b> ${esc(e)}</span>`).join('');
      return `<div class="res-sl" role="group" aria-label="${title}"><span class="res-sl-t" aria-hidden="true">${title}</span><div class="res-sl-b">${track}${vals}${usage}<span class="res-cap">${esc(cap)}</span>${errHtml}</div></div>`;
    };
    const items = t.rows.map((r) => {
      const tag = r.tag ? `<span class="lbl" style="align-self:flex-start">${esc(r.tag)}</span>` : '';
      const chg = r.changed ? `<span class="res-chip">Changed</span>` : '';
      const zero = ['cpuG', 'cpuM', 'memG', 'memM'].every((k) => num(r.v[k]) === 0) ? `<span class="res-cap">No limits set yet</span>` : '';
      return `<li class="res-row${r.changed ? ' chg' : ''}" aria-label="${esc(r.name)}"><div class="cell-name"><span class="res-nm" title="${esc(r.name)}">${esc(r.name)}</span>${r.sub ? `<span class="muted mono" style="font-size:12px">${esc(r.sub)}</span>` : ''}${tag}${chg}${zero}</div>${slider(r, 'cpu')}${slider(r, 'mem')}</li>`;
    }).join('');
    return `<div class="res-wrap"><ul class="res-list" aria-label="${esc(t.first)} limits">${items}</ul></div>`;
  };
  R.tableSkeleton = () => `<div aria-busy="true" role="status" aria-label="Loading" style="display:flex;flex-direction:column;gap:14px">${[1, 2, 3, 4, 5].map(() => skel('100%', '48px')).join('')}</div>`;
  const empty = (title, text, extra) => `<div style="display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center;padding:40px 16px"><h3>${esc(title)}</h3>${text ? `<p class="muted" style="font-size:13.5px;max-width:56ch">${esc(text)}</p>` : ''}${extra || ''}</div>`;
  R.empty = empty;

  /* ---------- the page frame (side-menu shell look: pinned header, scrolling body, pinned footer) ---------- */
  R.page = function (p) {
    if (p.live) {
      // the live screens sit in the prototype's ordinary page frame (h1, then content); the shell turns the h1 into the page header
      const foot = p.foot ? `<div class="res-foot" style="padding:12px 0;border-top:1px solid var(--line);background:none">${p.foot}</div>` : '';
      return `<main style="flex:1;min-width:0;padding:24px 40px;overflow:hidden;display:flex;flex-direction:column;gap:20px" data-res-page="${esc(p.key || '')}"><h1 tabindex="-1">${esc(p.title)}</h1>
<div data-sc="panel" tabindex="0" role="region" aria-label="${esc(p.title)}" style="flex:1 1 0;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:16px">${p.body}</div>${foot}</main>`;
    }
    const foot = p.foot ? `<div class="res-foot">${p.foot}</div>` : '';
    return `<main id="main" class="s-main s-fill" data-res-page="${esc(p.key || '')}"><div class="s-ph"><div class="s-ph-title"><div class="row" style="gap:10px;flex-wrap:wrap"><h1 tabindex="-1">${esc(p.title)}</h1></div>${p.sub ? `<div class="s-ph-meta">${esc(p.sub)}</div>` : ''}</div></div>
<div data-sc="panel" tabindex="0" role="region" aria-label="${esc(p.title)}" style="flex:1 1 0;min-height:0;overflow-y:auto;padding:16px 32px 24px;display:flex;flex-direction:column;gap:16px">${p.body}</div>${foot}</main>`;
  };

  /* ---------- Capacity page (platform admin) ---------- */
  /* m: {state, unset, over, stale, pool:{cpu:{max,g,res}, mem:{...}}, rows, dirty (count of edited rows), saving, review:{rows, errors}, toast, budget:{cpu:{used,total}, mem:{...}}} */
  R.budgetLine = function (b, bad) {
    const part = (x, u) => `${fmt(x.used)} of ${x.total == null ? 'Not set' : fmt(x.total)} ${u}`;
    return `<span class="res-ro"${bad ? ' style="color:var(--fail)"' : ''}>Budget: ${part(b.cpu, 'CPU')} and ${part(b.mem, 'GB')} guaranteed</span>`;
  };
  R.capacity = function (m, o) {
    const unset = !!m.unset;
    let body = '';
    if (unset) body += banner('warn', IC.warn, R.txt.platformUnsetPage);
    if (m.over) body += banner('err', IC.warn, R.txt.over);
    if (m.stale) body += banner('warn', IC.warn, R.txt.stale, '', `<button class="btn"${L(o, 'data-act="res-reload"')}>${IC.retry}Reload</button>`);
    if (m.formBanner) body += banner('err', IC.warn, m.formBanner.title, m.formBanner.detail);
    if (m.state === 'loading') {
      body += R.summary({ state: 'loading', title: 'Platform capacity' }, o) + R.tableSkeleton();
      return R.page({ live: !!(o && o.live), key: 'capacity', title: 'Capacity', body });
    }
    if (m.state === 'error') {
      body += R.errBanner(o);
      return R.page({ live: !!(o && o.live), key: 'capacity', title: 'Capacity', body });
    }
    const p = m.pool;
    body += R.summary({ state: 'default', title: 'Platform capacity', noMax: unset, cpu: R.acct(p.cpu.g, p.cpu.max || 0, p.cpu.res), mem: R.acct(p.mem.g, p.mem.max || 0, p.mem.res) }, o);
    if (m.state === 'empty') {
      body += empty('No organizations yet', 'Create an organization first. Its capacity limits start at 0 and 0.');
      return R.page({ live: !!(o && o.live), key: 'capacity', title: 'Capacity', body });
    }
    body += `<section style="display:flex;flex-direction:column;gap:10px"><div class="row" style="justify-content:space-between;gap:12px"><h2 style="font-size:15px">Organizations</h2><span class="res-why">Maximum is the most an organization can borrow up to.</span></div>${R.table({ first: 'Organization', rows: m.rows, saving: m.saving }, o)}</section>`;
    const dirty = m.dirty || 0;
    const blocked = m.saving;
    const foot = `${R.budgetLine(m.budget, m.budgetBad)}<span class="grow"></span>${dirty ? `<span class="res-why">${dirty} ${dirty === 1 ? 'organization' : 'organizations'} edited</span><button class="btn ghost"${blocked ? ' disabled' : ''}${L(o, 'data-act="res-discard"')}>Discard changes</button>` : ''}<button class="btn primary"${!dirty || blocked ? ' disabled' : ''}${m.saving ? ' aria-busy="true"' : ''}${L(o, 'data-act="res-review"')}>${m.saving ? 'Saving…' : 'Review changes'}</button>`;
    const page = R.page({ live: !!(o && o.live), key: 'capacity', title: 'Capacity', body, foot });
    return page;
  };
  /* The review dialog: before and after for the changed rows only, then Save all. */
  R.reviewDialog = function (rv, o) {
    const cell = (b, a, u) => (b === a ? `<span>${fmt(a)} ${u}</span>` : `<span><span class="a">${fmt(b)}</span><b style="font-weight:600">${fmt(a)} ${u}</b></span>`);
    const rows = rv.rows.map((r) => `<span style="font-weight:500">${esc(r.name)}</span>${cell(r.before.cpuG, r.after.cpuG, 'CPU')}${cell(r.before.cpuM, r.after.cpuM, 'CPU')}${cell(r.before.memG, r.after.memG, 'GB')}${cell(r.before.memM, r.after.memM, 'GB')}`).join('');
    const bud = rv.budget;
    const part = (x, u) => `${fmt(x.used)} of ${fmt(x.total)} ${u}`;
    const busy = rv.saving;
    return `<div class="overlay" style="z-index:4"><div class="dialog" role="dialog" aria-modal="true" aria-label="Review changes" style="width:720px">
<div class="d-b"><h2 style="font-size:18px">Review changes</h2><p class="muted" style="font-size:13.5px">${rv.rows.length === 1 ? 'One organization changes.' : rv.rows.length + ' organizations change.'} Only the changed rows are listed. Saving applies all of them together.</p>
<div class="res-diff"><span class="h">Organization</span><span class="h">CPU guaranteed</span><span class="h">CPU maximum</span><span class="h">Memory guaranteed</span><span class="h">Memory maximum</span>${rows}</div>
<p class="res-why" style="border-top:1px solid var(--line);padding-top:10px">Budget after saving: ${part(bud.cpu, 'CPU')} and ${part(bud.mem, 'GB')} guaranteed. ${esc(R.txt.applies)}</p>${rv.banner ? banner('err', IC.warn, rv.banner.title, rv.banner.detail) : ''}</div>
<div class="d-f"><button class="btn ghost"${busy ? ' disabled' : ''}${L(o, 'data-act="res-review-cancel"')}>Cancel</button><button class="btn primary"${busy ? ' disabled aria-busy="true"' : ''}${L(o, 'data-act="res-save-all"')}>${busy ? 'Saving…' : 'Save all'}</button></div></div></div>`;
  };
  R.toast = (title, sub) => `<div class="banner ok res-toast" role="status"><span class="b-ico">${IC.ok}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600;font-size:13px">${esc(title)}</b>${sub ? `<span class="muted" style="font-size:12px">${esc(sub)}</span>` : ''}</div></div>`;

  /* ---------- Resources tab (org owner and admin) ---------- */
  /* m: {state, platformUnset, noLimits, stale, readOnly, lowered, org:{cpu:{g,max,res}, mem:{...}}, rows, dirty, saving, budget} */
  R.orgResources = function (m, o) {
    let body = '';
    if (m.platformUnset) body += banner('warn', IC.warn, R.txt.platformUnsetTenant);
    if (m.noLimits) body += banner('off', IC.info, R.txt.noOrgLimits).replace('class="banner off"', 'class="banner off"');
    if (m.stale) body += banner('warn', IC.warn, R.txt.stale, '', `<button class="btn"${L(o, 'data-act="res-reload"')}>${IC.retry}Reload</button>`);
    if (m.formBanner) body += banner('err', IC.warn, m.formBanner.title, m.formBanner.detail);
    if (m.state === 'loading') {
      body += R.summary({ state: 'loading', title: 'Organization capacity' }, o) + R.tableSkeleton();
      return R.page({ live: !!(o && o.live), key: 'resources', title: 'Resources', body });
    }
    if (m.state === 'error') {
      body += R.errBanner(o);
      return R.page({ live: !!(o && o.live), key: 'resources', title: 'Resources', body });
    }
    const g = m.org;
    body += R.summary({ state: 'default', title: 'Organization capacity', none: m.noLimits, cpu: R.acct(g.cpu.g, g.cpu.max, g.cpu.res), mem: R.acct(g.mem.g, g.mem.max, g.mem.res) }, o);
    if (m.lowered) body += banner('off', IC.info, R.txt.applies);
    if (m.readOnly) body += banner('off', IC.info, 'You can see these but not change them.').replace('<b style="font-weight:600">', '<b style="font-weight:500">');
    const blocked = m.platformUnset || m.noLimits;
    let tbl;
    if (m.state === 'empty') tbl = empty('No projects yet', 'Projects appear here once they are created. Each starts with no limits of its own and uses the organization maximum.');
    else tbl = `${blocked ? `<p class="res-why">${m.noLimits ? 'Project limits can be set once a platform admin sets this organization\'s limits.' : 'Project limits can be set once the platform capacity is set.'}</p>` : ''}${R.table({ first: 'Project', rows: m.rows, readOnly: m.readOnly, disabled: blocked, saving: m.saving }, o)}`;
    body += `<section style="display:flex;flex-direction:column;gap:10px"><div class="row" style="justify-content:space-between;gap:12px"><h2 style="font-size:15px">Projects</h2><span class="res-why">Without limits, a project uses the organization maximum.</span></div>${tbl}</section>`;
    let foot = '';
    if (!m.readOnly && m.state !== 'empty') {
      const dirty = m.dirty || 0;
      foot = `${R.budgetLine(m.budget, m.budgetBad)}<span class="grow"></span>${dirty ? `<button class="btn ghost"${m.saving ? ' disabled' : ''}${L(o, 'data-act="res-discard"')}>Discard changes</button>` : ''}<button class="btn primary"${!dirty || blocked || m.saving ? ' disabled' : ''}${m.saving ? ' aria-busy="true"' : ''}${L(o, 'data-act="res-save-org"')}>${m.saving ? 'Saving…' : 'Save changes'}</button>`;
    }
    return R.page({ live: !!(o && o.live), key: 'resources', title: 'Resources', body, foot });
  };

  /* ---------- project Limits tab: capacity (read-only) and runner size ---------- */
  /* c: {state: 'default'|'loading'|'error', noLimits, platformUnset, g:{cpu,mem}, max:{cpu,mem}, res:{cpu,mem}} */
  R.projectCapacity = function (c, o) {
    const sec = (body) => `<section style="display:grid;grid-template-columns:260px minmax(0,1fr);gap:32px;padding:22px 0;border-bottom:1px solid var(--line)"><div style="display:flex;flex-direction:column;gap:4px"><h2 style="font-size:15px" class="row">Capacity<span class="lbl" style="margin-left:8px">Set by your organization</span></h2><p class="muted" style="font-size:13px">What this project can reserve. Organization admins change it.</p></div><div style="display:flex;flex-direction:column;gap:14px;max-width:620px">${body}</div></section>`;
    let b = '';
    if (c.platformUnset) b += banner('warn', IC.warn, R.txt.platformUnsetTenant);
    if (c.state === 'loading') return sec(`<div aria-busy="true" role="status" aria-label="Loading usage" style="display:flex;flex-direction:column;gap:12px">${skel('100%', '8px')}${skel('100%', '34px')}${skel('100%', '8px')}${skel('100%', '34px')}</div>`);
    if (c.state === 'error') return sec(R.errBanner(o));
    const dimBlock = (dim) => {
      const a = R.acct(c.g[dim], c.max[dim], c.res[dim]);
      const u = unitOf(dim);
      return `<div class="res-line" style="grid-template-columns:72px minmax(0,1fr) 150px"><span class="nm">${dim === 'cpu' ? 'CPU' : 'Memory'}</span>${R.meter(a, dim)}<div class="vl"><b>${fmt(a.res)} of ${fmt(a.max)} ${u}</b><span>${fmt(a.bor)} borrowed, ${fmt(a.avail)} free</span></div></div>`;
    };
    if (c.noLimits) b += `<p class="res-why">No limits set yet. Runs wait until an organization admin sets this project's limits.</p>`;
    return sec(`${b}${dimBlock('cpu')}${dimBlock('mem')}${R.legend()}`);
  };
  /* r: {cpu, mem (strings), err:{cpu,mem}, readOnly, saving, maxCpu, maxMem (project maximum numbers), above: bool, noLimits} */
  R.runnerSize = function (r, o) {
    const dis = r.saving || r.readOnly;
    const e = r.err || {};
    const f = (id, key, label, unit, help) => `<div class="field"><label for="${id}">${label}</label><div class="row"><input id="${id}" class="input num${e[key] ? ' bad' : ''}" inputmode="decimal" value="${esc(r[key])}" aria-describedby="${id}h${e[key] ? ' ' + id + 'e' : ''}"${e[key] ? ' aria-invalid="true"' : ''}${dis ? ' disabled' : ''} style="width:90px"${L(o, `data-on="res-run" data-f="${key}"`)}><span class="muted">${unit}</span></div><span id="${id}h" class="help">${help}</span>${e[key] ? `<span id="${id}e" class="ferr" role="alert">${esc(e[key])}</span>` : ''}</div>`;
    const n = R.runsAtOnce(r.maxCpu, r.maxMem, parseFloat(r.cpu), parseFloat(r.mem));
    const shown = n == null || isNaN(n) ? 0 : n;
    const hint = r.noLimits || r.maxCpu === 0 || r.maxMem === 0
      ? '<span class="help">No limits set yet, so no run fits. Runs wait until an organization admin sets this project\'s limits.</span>'
      : `<span class="help">The lower of what its CPU and memory allow.</span>`;
    const warn = r.above && !e.cpu && !e.mem ? banner('warn', IC.warn, 'Runner size is above the project maximum. New runs will fail until you lower it.') : '';
    const note = r.readOnly ? `<div class="banner off" role="note" style="align-items:center;padding:10px 14px"><span class="b-ico">${IC.info}</span><span class="muted" style="font-size:13px">You can see these but not change them.</span></div>` : '';
    const body = `${note}${warn}<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 20px">${f('rs1', 'cpu', 'CPU (cores)', 'cores', 'CPU reserved for each run.')}${f('rs2', 'mem', 'Memory (GB)', 'GB', 'Memory reserved for each run.')}</div>
<div class="field"><span class="flabel" id="rs3l">Runs at once</span><div class="res-runs" role="status" aria-labelledby="rs3l"><b data-res-runs data-max-cpu="${r.maxCpu}" data-max-mem="${r.maxMem}">${shown}</b><span class="muted">runs</span></div>${hint}</div>`;
    return `<section style="display:grid;grid-template-columns:260px minmax(0,1fr);gap:32px;padding:22px 0;border-bottom:1px solid var(--line)"><div style="display:flex;flex-direction:column;gap:4px"><h2 style="font-size:15px" class="row">Runner size</h2><p class="muted" style="font-size:13px">The size of one run.</p></div><div style="display:flex;flex-direction:column;gap:14px;max-width:620px">${body}</div></section>`;
  };
  /* The setup step 2 version: two fields and the read-only number, no section frame. */
  R.runnerSetup = function (r, o) {
    const e = r.err || {};
    const f = (id, key, label, unit) => `<div class="field"><label for="${id}">${label}</label><div class="row"><input id="${id}" class="input num${e[key] ? ' bad' : ''}" inputmode="decimal" value="${esc(r[key])}" aria-describedby="${id}h${e[key] ? ' ' + id + 'e' : ''}"${e[key] ? ' aria-invalid="true"' : ''} style="width:90px"${L(o, `data-on="${(o && o.on) || 'w2'}" data-f="${key === 'cpu' ? 'runnerCpu' : 'runnerMem'}"`)}><span class="muted">${unit}</span></div>${e[key] ? `<span id="${id}e" class="ferr" role="alert">${esc(e[key])}</span>` : ''}</div>`;
    const n = R.runsAtOnce(r.maxCpu, r.maxMem, parseFloat(r.cpu), parseFloat(r.mem));
    const shown = n == null || isNaN(n) ? 0 : n;
    return `<div style="display:flex;flex-direction:column;gap:10px"><div><span class="flabel">Runner size</span><p class="help">CPU and memory reserved for each run. Runs at once is worked out from your project's maximum.</p></div>
<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;align-items:start">${f('w-rs-cpu', 'cpu', 'CPU (cores)', 'cores')}${f('w-rs-mem', 'mem', 'Memory (GB)', 'GB')}<div class="field"><span class="flabel" id="w-rs-l">Runs at once</span><div class="res-runs" role="status" aria-labelledby="w-rs-l"><b data-res-runs data-max-cpu="${r.maxCpu}" data-max-mem="${r.maxMem}">${shown}</b><span class="muted">runs</span></div><span class="help">Read only.</span></div></div></div>`;
  };

  /* ---------- queued reasons (runs list and run detail) ---------- */
  R.reason = {
    full: (level) => `Waiting for capacity: ${level} is full`,
    platform: 'Blocked: platform capacity is not set',
    org: 'Blocked: no capacity allocated to this organization',
    project: 'Blocked: no capacity allocated to this project',
    tooBig: "Failed: run size is larger than this project's maximum",
  };


  /* =========================================================================================================
     Fake data and the pure rules (same numbers on the boards and on the live screens)
     ========================================================================================================= */
  const dim2 = (g, m, res) => ({ g, m, res });
  /* The platform total comes from env (RESOURCE_POOL_*). Orgs and projects are in cores and GB. */
  R.seed = function () {
    return {
      pool: { cpu: 64, mem: 256 },
      orgs: [
        { slug: 'harbor-labs', name: 'Harbor Labs', cpu: dim2(16, 24, 18), mem: dim2(64, 96, 72), version: 3 },
        { slug: 'northwind', name: 'Northwind Analytics', cpu: dim2(12, 24, 8), mem: dim2(48, 96, 32), version: 1 },
        { slug: 'riverside', name: 'Riverside Municipal Water and Power Utilities Digital Services', cpu: dim2(8, 16, 2), mem: dim2(32, 64, 8), version: 2 },
        { slug: 'acme-rockets', name: 'Acme Rockets', cpu: dim2(0, 0, 0), mem: dim2(0, 0, 0), version: 0 },
        { slug: 'bluefin-health', name: 'Bluefin Health', cpu: dim2(0, 0, 0), mem: dim2(0, 0, 0), version: 0 },
      ],
      projects: {
        'harbor-labs': [
          { id: 'invoicer-api', cpu: dim2(4, 8, 8), mem: dim2(16, 32, 32), set: true, runner: { cpu: '4', mem: '16' } },
          { id: 'invoicer-web', cpu: dim2(4, 12, 8), mem: dim2(16, 48, 32), set: true, runner: { cpu: '2', mem: '8' } },
          { id: 'docs-site', cpu: dim2(2, 4, 2), mem: dim2(8, 16, 8), set: true, runner: { cpu: '2', mem: '8' } },
          { id: 'billing-jobs', cpu: dim2(0, 24, 0), mem: dim2(0, 96, 0), set: false, runner: { cpu: '2', mem: '4' } },
        ],
        northwind: [{ id: 'forecast-service', cpu: dim2(8, 16, 8), mem: dim2(32, 64, 32), set: true, runner: { cpu: '4', mem: '16' } }],
        riverside: [],
      },
    };
  };
  const num = (s) => (/^\d+$/.test(String(s).trim()) ? Number(s) : NaN);
  const vals = (cpu, mem) => ({ cpuG: fmt(cpu.g), cpuM: fmt(cpu.m), memG: fmt(mem.g), memM: fmt(mem.m) });
  R.vals = vals;
  const sameVals = (a, b) => ['cpuG', 'cpuM', 'memG', 'memM'].every((k) => String(a[k]).trim() === String(b[k]).trim());

  /* Rows of the Capacity page: orgs. edits[slug] = staged strings. */
  R.orgRows = function (S, edits) {
    return S.orgs.map((o) => {
      const saved = vals(o.cpu, o.mem);
      const v = Object.assign({}, saved, (edits || {})[o.slug] || {});
      return { id: o.slug, name: o.name, sub: '/o/' + o.slug, tag: o.cpu.m === 0 && o.mem.m === 0 && o.cpu.g === 0 ? 'No limits set yet' : '', cpu: o.cpu, mem: o.mem, v, saved, changed: !sameVals(v, saved) };
    });
  };
  /* Rows of the Resources tab: projects of one org. A project with no limits shows 0 guaranteed and the org's maximum (BR-27). */
  R.projectRows = function (S, slug, edits) {
    const org = S.orgs.find((o) => o.slug === slug);
    return (S.projects[slug] || []).map((p) => {
      const saved = vals(p.cpu, p.mem);
      const v = Object.assign({}, saved, (edits || {})[p.id] || {});
      return { id: p.id, name: p.id, tag: p.set ? '' : 'Not set: uses the organization maximum', cpu: p.cpu, mem: p.mem, v, saved, changed: !sameVals(v, saved), org };
    });
  };
  /* Validation (BR-6, BR-7, BR-25, BR-26). rows: staged rows; parent: {cpuMax, memMax, cpuG, memG} (cpuMax null = platform total unset);
     kind 'org' | 'project'. Returns {errors:{id:{field:msg}}, sums:{cpu,mem}, bad:bool}. Only edited rows get a message. */
  R.validate = function (rows, parent, kind, over) {
    const errors = {};
    const put = (id, k, msg) => { (errors[id] = errors[id] || {})[k] = errors[id][k] || msg; };
    const parentName = kind === 'org' ? 'platform total' : "organization's maximum";
    const sums = { cpu: 0, mem: 0 };
    rows.forEach((r) => {
      const n = {};
      ['cpuG', 'cpuM', 'memG', 'memM'].forEach((k) => { n[k] = num(r.v[k]); });
      sums.cpu += isNaN(n.cpuG) ? 0 : n.cpuG;
      sums.mem += isNaN(n.memG) ? 0 : n.memG;
      if (!r.changed) return;
      ['cpuG', 'cpuM', 'memG', 'memM'].forEach((k) => { if (isNaN(n[k])) put(r.id, k, 'Enter a whole number, 0 or more.'); });
      [['cpu', 'CPU', 'cpuG', 'cpuM'], ['mem', 'GB', 'memG', 'memM']].forEach(([d, u, gk, mk]) => {
        const pmax = d === 'cpu' ? parent.cpuMax : parent.memMax;
        if (!isNaN(n[gk]) && !isNaN(n[mk]) && n[gk] > n[mk]) put(r.id, gk, 'Guaranteed is above the maximum.');
        if (pmax == null) { if (!isNaN(n[gk]) && n[gk] > 0) put(r.id, gk, 'Set the platform capacity first'); }
        else if (!isNaN(n[mk]) && n[mk] > pmax) put(r.id, mk, `Maximum is above the ${parentName} (${fmt(pmax)} ${u}).`);
        const was = r.saved[gk];
        if (over && !isNaN(n[gk]) && n[gk] > Number(was)) put(r.id, gk, 'The platform is over-allocated. You can only lower guarantees.');
      });
    });
    const limG = { cpu: kind === 'org' ? parent.cpuMax : parent.cpuG, mem: kind === 'org' ? parent.memMax : parent.memG };
    [['cpu', 'CPU', 'cpuG'], ['mem', 'GB', 'memG']].forEach(([d, u, gk]) => {
      if (limG[d] != null && sums[d] > limG[d] && !(over && kind === 'org')) {
        const target = rows.filter((r) => r.changed && Number(r.v[gk]) > Number(r.saved[gk]));
        (target.length ? target : rows.filter((r) => r.changed)).forEach((r) => put(r.id, gk, `Guarantees add up to ${fmt(sums[d])} of ${fmt(limG[d])} ${u}${kind === 'org' ? '.' : ", the organization's guarantee."}`));
      }
    });
    return { errors, sums, bad: Object.keys(errors).length > 0 };
  };

  /* Model of the Capacity page for R.capacity. S: seed (pool.cpu null = unset). ui: {state, edits, saving, stale, formBanner, errors} */
  R.platformModel = function (S, ui) {
    ui = ui || {};
    const rows = R.orgRows(S, ui.edits);
    const sum = (k, d) => S.orgs.reduce((a, o) => a + o[d][k], 0);
    const pc = S.pool.cpu, pm = S.pool.mem;
    const unset = pc == null || pm == null;
    const over = !unset && (sum('g', 'cpu') > pc || sum('g', 'mem') > pm);
    const errs = ui.errors || {};
    rows.forEach((r) => { r.err = errs[r.id]; });
    const used = { cpu: 0, mem: 0 };
    rows.forEach((r) => { used.cpu += Number(r.v.cpuG) || 0; used.mem += Number(r.v.memG) || 0; });
    const budget = { cpu: { used: used.cpu, total: pc }, mem: { used: used.mem, total: pm } };
    return {
      state: ui.state || 'default', unset, over, stale: !!ui.stale, formBanner: ui.formBanner, saving: !!ui.saving,
      pool: { cpu: { max: pc, g: sum('g', 'cpu'), res: sum('res', 'cpu') }, mem: { max: pm, g: sum('g', 'mem'), res: sum('res', 'mem') } },
      rows, dirty: rows.filter((r) => r.changed).length, budget, budgetBad: !unset && (used.cpu > pc || used.mem > pm),
    };
  };
  /* Model of the Resources tab for R.orgResources. */
  R.orgModel = function (S, slug, ui) {
    ui = ui || {};
    const org = S.orgs.find((o) => o.slug === slug);
    const rows = R.projectRows(S, slug, ui.edits);
    const errs = ui.errors || {};
    rows.forEach((r) => { r.err = errs[r.id]; });
    const used = { cpu: 0, mem: 0 };
    rows.forEach((r) => { used.cpu += Number(r.v.cpuG) || 0; used.mem += Number(r.v.memG) || 0; });
    const noLimits = org.cpu.m === 0 && org.mem.m === 0;
    const lowered = !!ui.lowered;
    return {
      state: ui.state || 'default', platformUnset: S.pool.cpu == null || S.pool.mem == null, noLimits, stale: !!ui.stale, readOnly: !!ui.readOnly, lowered,
      formBanner: ui.formBanner, saving: !!ui.saving, org: { cpu: { g: org.cpu.g, max: org.cpu.m, res: org.cpu.res }, mem: { g: org.mem.g, max: org.mem.m, res: org.mem.res } },
      rows, dirty: rows.filter((r) => r.changed).length,
      budget: { cpu: { used: used.cpu, total: org.cpu.g }, mem: { used: used.mem, total: org.mem.g } }, budgetBad: used.cpu > org.cpu.g || used.mem > org.mem.g,
    };
  };

  root.ADR = R;
  if (typeof module !== 'undefined' && module.exports) module.exports = R;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
