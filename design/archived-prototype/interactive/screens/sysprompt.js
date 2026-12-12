/* System prompt, live screen (docs/superpowers/specs/2026-12-05-admin-ticket-prompt-design.md): Platform admin > System prompt
   (/platform/system-prompt, platform admin only). Edit, insert a placeholder at the cursor, Preview (sample values, saves nothing),
   Save (needs the three placeholders, 8000 characters at most), Restore default (confirmation). The markup is screens/sysprompt-view.js,
   the same code the PlatformSystemPrompt* boards were written from. Loads before screens/sidenav.js. */
(function () {
  'use strict';
  const AD = window.AD;
  const P = window.ADSP;
  const A = AD.acts;

  /* the one global template: null means the built-in default (fake data, reset with the other fake data) */
  const store = () => (AD.state.sp = AD.state.sp || { saved: null });
  const U = () => (AD.ui.sp = AD.ui.sp || { draft: null, preview: null, previewing: false, saving: false, restore: null, banner: null, toast: null, error: null });
  const scen = () => (AD.cur && AD.cur.q && AD.cur.q.s) || 'live';
  const savedText = () => (store().saved == null ? P.DEFAULT_TEXT : store().saved);
  const textNow = () => (U().draft == null ? savedText() : U().draft);

  const FORBIDDEN = () => AD.boardOut('PlatformSystemPromptForbidden');
  function model() {
    const u = U();
    const s = scen();
    if (s === 'loading' || s === 'error') return { state: s };
    const text = textNow();
    return { state: 'default', text, isDefault: store().saved == null, error: u.error, saving: u.saving, previewing: u.previewing, formBanner: u.banner, preview: u.preview, toast: u.toast, restore: u.restore };
  }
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
  function toast(msg) {
    const u = U();
    u.toast = msg;
    setTimeout(() => { if (u.toast === msg) { u.toast = null; if (AD.cur && AD.cur.screen === 'platform.sysprompt') AD.render(); } }, 4000);
  }

  AD.screens['platform.sysprompt'] = {
    title: 'System prompt',
    snaps: () => [{ id: 'loading', label: 'Loading', group: 'Live variants' }, { id: 'error', label: 'Error', group: 'Live variants' }, { id: 'previewerror', label: 'Preview fails (live: click Preview)', group: 'Live variants' }].concat(AD.snapGroup(AD.boardNames(/^PlatformSystemPrompt/), 'System prompt (static, as drawn)')),
    render(ctx) {
      const s = ctx.scen;
      if (!ctx.user.platform || s === 'forbidden') return FORBIDDEN();
      if (s === 'crash') return AD.boardOut('RouteError');
      if (s !== 'live' && s !== 'previewerror' && AD.B[s]) return AD.boardOut(s);
      return { header: 'platform', h: 900, title: 'System prompt', crumbs: [{ label: 'System prompt' }], html: P.screen(model(), { live: true }) };
    },
  };

  AD.inputs.sp = (t) => {
    const u = U();
    u.draft = t.value;
    u.error = P.validate(u.draft); u.banner = null; u.preview = null;
    rerender(t);
  };
  const check = () => {
    const u = U();
    const e = P.validate(textNow());
    u.error = e;
    return e;
  };
  A['sp-insert'] = (t) => {
    const u = U();
    const ta = document.getElementById('sp-ta');
    const tok = '{{' + t.dataset.key + '}}';
    const v = textNow();
    const a = ta ? ta.selectionStart : v.length;
    const b = ta ? ta.selectionEnd : v.length;
    u.draft = v.slice(0, a) + tok + v.slice(b);
    u.error = P.validate(u.draft); u.banner = null; u.preview = null;
    AD.render();
    const el = document.getElementById('sp-ta');
    if (el) { el.focus(); const p = a + tok.length; try { el.setSelectionRange(p, p); } catch (e) { /* ignore */ } }
  };
  A['sp-preview'] = () => {
    const u = U();
    if (u.previewing || u.saving) return;
    if (check()) { u.preview = null; AD.render(); return; }
    u.previewing = true; u.preview = null; AD.render();
    const fail = scen() === 'previewerror';
    setTimeout(() => {
      u.previewing = false;
      u.preview = fail ? { error: 'Could not render the preview. Your text is untouched.' } : { text: P.render(textNow(), P.PREVIEW_VALUES) };
      AD.render();
    }, 500);
  };
  A['sp-save'] = () => {
    const u = U();
    if (u.saving || u.previewing) return;
    if (check()) { AD.render(); const ta = document.getElementById('sp-ta'); if (ta) ta.focus(); return; }
    const fail = AD.takeFail();
    u.saving = true; u.banner = null; AD.render();
    setTimeout(() => {
      u.saving = false;
      if (fail === '403' || fail === '500') { u.banner = { title: 'Could not save. Nothing was applied.', detail: 'Your entries are kept. Try again.' }; AD.render(); return; }
      store().saved = textNow();
      u.draft = null; u.preview = null;
      toast('System prompt saved');
      AD.render();
    }, 600);
  };
  A['sp-restore'] = () => { const u = U(); if (u.saving || u.previewing) return; u.restore = { state: 'confirm' }; AD.render(); const b = AD.$('.overlay .d-f .btn.solid-danger'); if (b) b.focus(); };
  const closeRestore = () => { U().restore = null; AD.render(); const b = document.getElementById('sp-restore'); if (b) b.focus(); };
  A['sp-restore-cancel'] = () => { const r = U().restore; if (r && r.state === 'restoring') return; closeRestore(); };
  A['sp-restore-ok'] = () => {
    const u = U(); const r = u.restore; if (!r || r.state === 'restoring') return;
    const fail = AD.takeFail();
    r.state = 'restoring'; AD.render();
    setTimeout(() => {
      if (fail === '403' || fail === '500') { r.state = 'error'; AD.render(); return; }
      store().saved = null; u.draft = null; u.error = null; u.banner = null; u.preview = null; u.restore = null;
      toast('Default prompt restored');
      AD.render();
      const b = document.getElementById('sp-restore'); if (b) b.focus();
    }, 500);
  };
  A['sp-retry'] = () => { AD.setQuery({ s: null }); };
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const r = AD.ui && AD.ui.sp && AD.ui.sp.restore;
    if (r && r.state !== 'restoring' && AD.cur && AD.cur.screen === 'platform.sysprompt') closeRestore();
  });

  /* ---------- route: /platform/system-prompt ---------- */
  const resolve = AD.resolve;
  AD.resolve = function (route) {
    const p = route.parts;
    if (p[0] === 'platform' && p[1] === 'system-prompt' && p.length === 2) return { screen: 'platform.sysprompt', params: {} };
    return resolve(route);
  };
})();
