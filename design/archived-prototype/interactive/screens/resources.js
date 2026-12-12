/* Hierarchical resource allocation, live screens (docs/superpowers/specs/2026-12-01-hierarchical-resource-allocation-design.md):
   Capacity (/platform/capacity, platform admin) and the org Resources tab (/o/<org>/settings/resources, org owner and admin).
   Both edit CPU and memory limits in a staged table with the spec's rules (screens/resources-view.js holds the rules and the
   markup, the same code the PlatformCapacity* and OrgResources* boards were written from). Loads before screens/sidenav.js. */
(function () {
  'use strict';
  const AD = window.AD;
  const R = window.ADR;
  const A = AD.acts;
  const esc = AD.esc;

  /* ---------- data: one fake store, reset with the other fake data ---------- */
  const allOrgs = () => AD.state.orgs.concat((AD.state.platform && AD.state.platform.extraOrgs) || []);
  function store() {
    if (!AD.state.res) { AD.state.res = R.seed(); AD.ui.res = null; }
    const S = AD.state.res;
    // A new org starts at 0 and 0 (BR-24); names follow the org list.
    allOrgs().forEach((o) => {
      const have = S.orgs.find((x) => x.slug === o.slug);
      if (have) have.name = o.name;
      else S.orgs.push({ slug: o.slug, name: o.name, cpu: { g: 0, m: 0, res: 0 }, mem: { g: 0, m: 0, res: 0 }, version: 0 });
      if (!S.projects[o.slug]) S.projects[o.slug] = [];
    });
    // projects created in the prototype later show up as "not set" (BR-27)
    Object.keys(S.projects).forEach((slug) => {
      (AD.state.projects[slug] || []).forEach((p) => {
        if (!S.projects[slug].some((x) => x.id === p.id)) S.projects[slug].push({ id: p.id, cpu: { g: 0, m: 0, res: 0 }, mem: { g: 0, m: 0, res: 0 }, set: false, runner: { cpu: '2', mem: '4' } });
      });
    });
    return S;
  }
  AD.resStore = store;
  const U = () => (AD.ui.res = AD.ui.res || { cap: { edits: {}, errors: null, review: null, saving: false, stale: false, banner: null }, org: { edits: {}, errors: null, saving: false, stale: false, banner: null, lowered: false } });
  const scen = () => (AD.cur && AD.cur.q && AD.cur.q.s) || 'live';
  /* Live variants of the data, chosen with the scenario control (the saved numbers are shared). */
  function view(s, slug) {
    const base = store();
    const v = Object.assign({}, base);
    if (s === 'unset') v.pool = { cpu: null, mem: null };
    if (s === 'overalloc') v.pool = { cpu: 32, mem: 128 };
    if (s === 'nolimits' && slug) {
      v.orgs = base.orgs.map((o) => (o.slug === slug ? Object.assign({}, o, { cpu: { g: 0, m: 0, res: 0 }, mem: { g: 0, m: 0, res: 0 } }) : o));
      v.projects = Object.assign({}, base.projects, { [slug]: (base.projects[slug] || []).map((p) => Object.assign({}, p, { cpu: { g: 0, m: 0, res: 0 }, mem: { g: 0, m: 0, res: 0 }, set: false })) });
    }
    return v;
  }
  const keepFocus = (id) => {
    const el = id && document.getElementById(id);
    if (el) { el.focus(); try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) { /* not a text input */ } }
  };
  function rerender(t) {
    const id = t && t.id;
    const panel = AD.$('[data-sc="panel"]');
    const top = panel ? panel.scrollTop : 0;
    const pos = t && typeof t.selectionStart === 'number' ? t.selectionStart : null;
    AD.render();
    const p2 = AD.$('[data-sc="panel"]');
    if (p2) p2.scrollTop = top;
    const el = id && document.getElementById(id);
    if (el) { el.focus(); if (pos != null) { try { el.setSelectionRange(pos, pos); } catch (e) { /* ignore */ } } }
  }
  const SNAP_GROUP = 'Resource limits (static, as drawn)';

  /* ---------- the audit sentences ---------- */
  function audit(org, target, level) {
    AD.addAudit(org, { k: 'resource', target, level });
  }

  /* =========================================================================================================
     Capacity (platform admin): all orgs in one table, review, one save
     ========================================================================================================= */
  const FORBIDDEN = { header: 'global', h: 900, title: "You don't have access", html: `<main style="flex:1;min-width:0;padding:24px 40px;overflow:hidden;display:flex;flex-direction:column;gap:20px"><div style="flex:1;display:flex;justify-content:center;padding:72px 0"><div style="width:100%;max-width:760px;display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center"><h1 style="font-size:28px">You don't have access</h1><p class="muted" style="font-size:15px;max-width:56ch">This area is for platform admins.</p></div></div></main>` };
  const capOut = (main, overlay) => ({ header: 'platform', h: 900, title: 'Capacity', crumbs: [{ label: 'Capacity' }], html: main + (overlay || '') });
  function capModel(s) {
    const u = U().cap;
    const sv = view(s);
    const ui = { state: ['loading', 'error', 'empty'].includes(s) ? s : 'default', edits: u.edits, errors: u.errors, saving: u.saving, stale: u.stale, formBanner: u.banner };
    if (s === 'empty') { const e = Object.assign({}, sv, { orgs: [] }); return { m: R.platformModel(e, ui), sv }; }
    return { m: R.platformModel(sv, ui), sv };
  }
  AD.screens['platform.capacity'] = {
    title: 'Capacity',
    snaps: () => [{ id: 'unset', label: 'Platform total not set (live, clickable)', group: 'Live variants' }, { id: 'overalloc', label: 'Platform total below the guarantees (live, clickable)', group: 'Live variants' }, { id: 'loading', label: 'Loading', group: 'Live variants' }, { id: 'error', label: 'Error', group: 'Live variants' }, { id: 'empty', label: 'No organizations', group: 'Live variants' }].concat(AD.snapGroup(AD.boardNames(/^PlatformCapacity/), SNAP_GROUP)),
    render(ctx) {
      const s = ctx.scen;
      if (!ctx.user.platform || s === 'forbidden') return FORBIDDEN;
      if (s === 'crash') return AD.boardOut('RouteError');
      if (s !== 'live' && AD.B[s]) return AD.boardOut(s);
      const u = U().cap;
      const { m } = capModel(s);
      let overlay = '';
      if (u.review) overlay = R.reviewDialog(u.review, { live: true });
      return capOut(R.capacity(m, { live: true }), overlay);
    },
  };
  AD.inputs.res = (t) => {
    const page = t.closest('[data-res-page]');
    const kind = page && page.getAttribute('data-res-page');
    const row = t.dataset.row; const f = t.dataset.f;
    const u = kind === 'capacity' ? U().cap : U().org;
    // two-handle slider: Guaranteed never passes Maximum
    const sib = document.getElementById('r-' + row + '-' + f.slice(0, -1) + (f.endsWith('G') ? 'M' : 'G'));
    if (sib) { const a = Number(t.value), b = Number(sib.value); const bad = f.endsWith('G') ? a > b : a < b; if (bad) t.value = sib.value; }
    u.edits[row] = Object.assign({}, u.edits[row], { [f]: t.value });
    if (u.errors && u.errors[row]) { delete u.errors[row][f]; }
    u.banner = null;
    rerender(t);
  };
  const firstErr = (errors) => { const row = Object.keys(errors)[0]; const f = row && Object.keys(errors[row])[0]; return row ? `r-${row}-${f}` : null; };
  A['res-review'] = () => {
    const u = U().cap; if (u.saving) return;
    const s = scen();
    const { m, sv } = capModel(s);
    const over = m.over;
    const v = R.validate(m.rows, { cpuMax: sv.pool.cpu, memMax: sv.pool.mem }, 'org', over);
    if (v.bad) { u.errors = v.errors; u.banner = null; AD.render(); keepFocus(firstErr(v.errors)); return; }
    u.errors = null;
    const rows = m.rows.filter((r) => r.changed);
    u.review = { rows: rows.map((r) => ({ id: r.id, name: r.name, before: r.saved, after: r.v })), budget: m.budget, saving: false, banner: null };
    AD.render();
    const b = AD.$('.overlay .d-f .btn.primary'); if (b) b.focus();
  };
  A['res-review-cancel'] = () => { const u = U().cap; if (u.review && u.review.saving) return; u.review = null; AD.render(); };
  A['res-discard'] = () => { const k = AD.cur.screen === 'platform.capacity' ? U().cap : U().org; k.edits = {}; k.errors = null; k.banner = null; AD.render(); };
  A['res-reload'] = () => { const k = AD.cur.screen === 'platform.capacity' ? U().cap : U().org; k.edits = {}; k.errors = null; k.stale = false; k.banner = null; if (k.review) k.review = null; AD.render(); };
  A['res-retry'] = () => { AD.setQuery({ s: null }); };
  A['res-save-all'] = () => {
    const u = U().cap; const rv = u.review; if (!rv || rv.saving) return;
    const fail = AD.takeFail();
    rv.saving = true; rv.banner = null; AD.render();
    setTimeout(() => {
      rv.saving = false;
      if (fail === '409') { u.review = null; u.stale = true; AD.render(); return; }
      if (fail === '403' || fail === '500') { rv.banner = { title: 'Could not save. Nothing was applied.', detail: 'Your entries are kept. Try again.' }; AD.render(); return; }
      const S = store();
      rv.rows.forEach((r) => {
        const o = S.orgs.find((x) => x.slug === r.id);
        o.cpu.g = Number(r.after.cpuG); o.cpu.m = Number(r.after.cpuM); o.mem.g = Number(r.after.memG); o.mem.m = Number(r.after.memM); o.version += 1;
        AD.paudit('resource-updated', { org: r.id, orgName: o.name });
      });
      u.review = null; u.edits = {}; u.errors = null; u.stale = false;
      AD.render();
      AD.toast('ok', 'Capacity saved', rv.rows.length + (rv.rows.length === 1 ? ' organization' : ' organizations') + ' updated. Applies to new runs. Running runs keep their reservation.');
    }, 700);
  };

  /* =========================================================================================================
     Resources tab (org owner and admin): the org's capacity and a table of its projects; no review step
     ========================================================================================================= */
  function orgModel(ctx) {
    const u = U().org;
    const s = ctx.scen;
    const sv = view(s, ctx.orgSlug);
    const ui = { state: ['loading', 'error', 'empty'].includes(s) ? s : 'default', edits: u.edits, errors: u.errors, saving: u.saving, stale: u.stale, formBanner: u.banner, lowered: u.lowered, readOnly: s === 'readonly' };
    const e = s === 'empty' ? Object.assign({}, sv, { projects: Object.assign({}, sv.projects, { [ctx.orgSlug]: [] }) }) : sv;
    return { m: R.orgModel(e, ctx.orgSlug, ui), sv };
  }
  AD.screens['settings.resources'] = {
    title: 'Settings, Resources',
    snaps: () => [{ id: 'unset', label: 'Platform total not set (live, clickable)', group: 'Live variants' }, { id: 'nolimits', label: 'Organization with no limits set yet (live)', group: 'Live variants' }, { id: 'readonly', label: 'Read-only (live)', group: 'Live variants' }, { id: 'loading', label: 'Loading', group: 'Live variants' }, { id: 'error', label: 'Error', group: 'Live variants' }, { id: 'empty', label: 'No projects', group: 'Live variants' }].concat(AD.snapGroup(AD.boardNames(/^OrgResources/), SNAP_GROUP)),
    render(ctx) {
      if (ctx.scen !== 'live' && AD.B[ctx.scen]) return AD.boardOut(ctx.scen);
      if (!ctx.perm.orgAdmin || ctx.scen === 'forbidden') return AD.settingsForbidden(ctx, 'resources');
      if (ctx.scen === 'crash') return AD.boardOut('RouteError');
      const { m } = orgModel(ctx);
      return AD.settingsOut(ctx, 'resources', R.orgResources(m, { live: true }));
    },
  };
  A['res-save-org'] = () => {
    const ctx = { orgSlug: AD.cur.params.org, scen: scen() };
    const u = U().org; if (u.saving) return;
    const { m, sv } = orgModel(ctx);
    const org = sv.orgs.find((o) => o.slug === ctx.orgSlug);
    const v = R.validate(m.rows, { cpuMax: org.cpu.m, memMax: org.mem.m, cpuG: org.cpu.g, memG: org.mem.g }, 'project', false);
    if (v.bad) { u.errors = v.errors; AD.render(); keepFocus(firstErr(v.errors)); return; }
    u.errors = null;
    const fail = AD.takeFail();
    u.saving = true; u.banner = null; AD.render();
    setTimeout(() => {
      u.saving = false;
      if (fail === '409') { u.stale = true; AD.render(); return; }
      if (fail === '403' || fail === '500') { u.banner = { title: 'Could not save. Nothing was applied.', detail: 'Your entries are kept. Try again.' }; AD.render(); return; }
      const S = store();
      const changed = m.rows.filter((r) => r.changed);
      changed.forEach((r) => {
        const p = S.projects[ctx.orgSlug].find((x) => x.id === r.id);
        p.cpu.g = Number(r.v.cpuG); p.cpu.m = Number(r.v.cpuM); p.mem.g = Number(r.v.memG); p.mem.m = Number(r.v.memM); p.set = true;
        if (p.cpu.m < p.cpu.res || p.mem.m < p.mem.res) u.lowered = true;
        audit(ctx.orgSlug, r.id, 'project');
      });
      u.edits = {}; u.stale = false;
      AD.render();
      AD.toast('ok', 'Project limits saved', 'Applies to new runs. Running runs keep their reservation.');
    }, 700);
  };

  /* ---------- the project Limits tab and setup step 2 read the same store ---------- */
  /* The numbers of one project: its capacity (a project without limits shows 0 guaranteed and the org maximum, BR-27), runner size, effective maximum. */
  AD.resProject = function (orgSlug, projectId) {
    const S = store();
    const org = S.orgs.find((o) => o.slug === orgSlug);
    const p = (S.projects[orgSlug] || []).find((x) => x.id === projectId);
    const orgMax = org ? { cpu: org.cpu.m, mem: org.mem.m } : { cpu: 0, mem: 0 };
    const pool = S.pool;
    const eff = (d) => (p && p.set ? p[d].m : orgMax[d]);
    return {
      p, org, pool, unset: pool.cpu == null || pool.mem == null,
      cap: { g: { cpu: p ? p.cpu.g : 0, mem: p ? p.mem.g : 0 }, max: { cpu: eff('cpu'), mem: eff('mem') }, res: { cpu: p ? p.cpu.res : 0, mem: p ? p.mem.res : 0 } },
    };
  };
  A['res-noop'] = () => {};
  /* "Runs at once" follows the typed runner size without a re-render (the Limits tab and setup step 2) */
  AD.resRuns = function () {
    const b = AD.$('[data-res-runs]'); if (!b) return;
    const c = AD.$('#w-rs-cpu') || AD.$('#rs1'); const m = AD.$('#w-rs-mem') || AD.$('#rs2');
    const n = R.runsAtOnce(Number(b.dataset.maxCpu), Number(b.dataset.maxMem), parseFloat(c && c.value), parseFloat(m && m.value));
    b.textContent = n == null || isNaN(n) ? 0 : n;
  };
  AD.inputs['res-run'] = (t) => {
    const l = AD.ui.ag && AD.ui.ag.lim; if (!l || !l.values) return;
    const key = t.dataset.f === 'cpu' ? 'runnerCpu' : 'runnerMem';
    l.values[key] = t.value;
    if (l.errors && l.errors[key]) { l.errors[key] = null; const e = document.getElementById(t.id + 'e'); if (e) e.remove(); t.classList.remove('bad'); t.removeAttribute('aria-invalid'); }
    AD.resRuns();
  };

  /* ---------- Escape closes the review dialog ---------- */
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const u = AD.ui && AD.ui.res && AD.ui.res.cap;
    if (u && u.review && !u.review.saving && AD.cur && AD.cur.screen === 'platform.capacity') { u.review = null; AD.render(); }
  });

  /* ---------- route: /platform/capacity ---------- */
  const resolve = AD.resolve;
  AD.resolve = function (route) {
    const p = route.parts;
    if (p[0] === 'platform' && p[1] === 'capacity' && p.length === 2) return { screen: 'platform.capacity', params: {} };
    return resolve(route);
  };
  // the screen map lists it
  const toggleMap = AD.controls && AD.controls.toggleMap;
  if (toggleMap) {
    AD.controls.toggleMap = function () {
      toggleMap();
      const box = AD.$('#pc-mapbox');
      if (!box || box.querySelector('[data-res-map]')) return;
      const side = /^#\/side\//.test(location.hash) ? '#/side' : '#';
      const o = '/o/' + AD.curOrg();
      const link = (path, label) => `<a href="${side}${path}">${esc(label)}</a>`;
      const hint = box.querySelector('.proto-hint');
      if (hint) hint.insertAdjacentHTML('afterend', `<div class="proto-map-g" data-res-map><b>Resource allocation (new)</b>${link('/platform/capacity', 'Capacity (platform admin)')}${link(o + '/settings/resources', 'Org settings: Resources')}${link(o + '/p/' + AD.curProject() + '/desk/agent?tab=limits', 'Project Limits: runner size')}</div>`);
    };
  }
})();
