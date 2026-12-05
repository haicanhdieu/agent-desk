/* System prompt page (docs/superpowers/specs/2026-12-05-admin-ticket-prompt-design.md): the markup of Platform Admin > System prompt
   (/platform/system-prompt). One source for the live screen (screens/sysprompt.js) and for the boards PlatformSystemPrompt*
   (the boards were written out from these functions). No DOM here: strings only, tokens and classes of the boards only. */
(function (root) {
  'use strict';
  const S = {};
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"'{}]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '{': '&#123;', '}': '&#125;' }[c]));
  S.esc = esc;
  const ic = (w, d) => `<svg aria-hidden="true" width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const IC = {
    warn: ic(18, '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>'),
    ok: ic(18, '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5 11 15l4.5-5.5"/>'),
    retry: ic(14, '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>'),
    doc: ic(15, '<path d="M6 4h9l3 3v13H6z"/><path d="M9 12h6M9 16h6"/>'),
    plus: ic(14, '<path d="M12 5v14M5 12h14"/>'),
  };
  S.IC = IC;

  S.css = `
.sp-grid{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:16px;align-items:start}
.sp-col{display:flex;flex-direction:column;gap:16px;min-width:0}
.sp-ta{width:100%;min-height:380px;border:1px solid var(--line2);background:#12151A;border-radius:6px;padding:10px 12px;color:var(--text);font-family:var(--mono);font-size:13px;line-height:1.6;resize:vertical}
.sp-ta[aria-invalid=true]{border-color:var(--fail)}
.sp-err{font-size:12.5px;color:var(--fail)}
.sp-tag{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:10px;border:1px solid var(--line2);background:var(--raised);color:var(--muted);font-size:12px}
.sp-tag.custom{border-color:var(--accent);color:var(--accent)}
.sp-ph{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}
.sp-ph:first-of-type{border-top:0;padding-top:0}
.sp-ph .nm{font-family:var(--mono);font-size:12.5px;color:var(--text)}
.sp-ph .mean{grid-column:1;font-size:13px;color:var(--muted)}
.sp-ph .smp{grid-column:1;font-size:12px;color:var(--faint)}
.sp-ph .st2{grid-column:2;grid-row:1;font-size:12px;color:var(--muted);text-align:right}
.sp-ph .st2.bad{color:var(--fail)}
.sp-ph .btn{grid-column:2;grid-row:2 / span 2;align-self:center}
.sp-pre{margin:0;white-space:pre-wrap;word-break:break-word;font-family:var(--mono);font-size:12.5px;line-height:1.55;background:#12151A;border:1px solid var(--line);border-radius:6px;padding:10px 12px;color:#D5DAE1;max-height:300px;overflow:auto}
.sp-sk{display:block;border-radius:5px;background:var(--raised)}
`;

  S.PLACEHOLDERS = [
    { key: 'ticket_url', meaning: 'URL of the issue or pull request', sample: 'https://github.com/acme/app/issues/42' },
    { key: 'repository', meaning: 'Repository full name', sample: 'acme/app' },
    { key: 'user_args', meaning: 'Text after the slash command', sample: 'fix the flaky login test' },
  ];
  /* sample values the API uses for Preview (spec, "Limits and validation") */
  S.PREVIEW_VALUES = { ticket_url: 'https://github.com/acme/widgets/issues/7', repository: 'acme/widgets', user_args: 'fix the flaky login test' };
  S.MAX = 8000;

  S.DEFAULT_TEXT = [
    'Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments with the code host\'s command-line client (for example gh) before you start.',
    'Arguments from the user: {{user_args}}',
    'When done, report back on the ticket.',
    'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
    'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
  ].join('\n');
  S.CUSTOM_TEXT = [
    'Ticket: {{ticket_url}} in {{repository}}. Read it and all its comments with the code host\'s command-line client (for example gh) before you start.',
    'Arguments from the user: {{user_args}}',
    'Work in small commits and keep the pull request description up to date.',
    'When done, report back on the ticket.',
    'RULE: RAM is capped (/sys/fs/cgroup/memory.max); exceeding it kills the pod. You MUST check memory before heavy tasks and order parallel work to fit, and MUST kill unused processes and shells and delete temp files.',
    'Before you end a turn, run `agentdesk-status done "<one-line summary>"` if the task is complete, or `agentdesk-status needs_input "<your question>"` if you need an answer from the human.',
  ].join('\n');

  /* validateTemplate: blank, over 8000, or a missing required placeholder. Returns null when valid. */
  S.validate = (text) => {
    const t = String(text == null ? '' : text);
    if (!t.trim()) return 'Enter the prompt template.';
    if (t.length > S.MAX) return `The template is over ${S.MAX} characters. Shorten it.`;
    const missing = S.PLACEHOLDERS.filter((p) => !t.includes('{{' + p.key + '}}')).map((p) => '{{' + p.key + '}}');
    if (missing.length) return 'Missing required placeholders: ' + missing.join(', ');
    return null;
  };
  /* single pass, values inserted literally, user_args on one line */
  S.render = (text, vals) => String(text).replace(/\{\{(ticket_url|repository|user_args)\}\}/g, (_, k) => String(vals[k]).replace(/\s*\n\s*/g, ' '));

  /* ---------- small parts ---------- */
  const L = (o, attrs) => (o && o.live ? ' ' + attrs : '');
  const banner = (tone, ico, title, detail, extra) => `<div class="banner ${tone}" role="${tone === 'err' ? 'alert' : 'status'}" style="align-items:center"><span class="b-ico">${ico}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600">${esc(title)}</b>${detail || ''}</div>${extra || ''}</div>`;
  const retryBtn = (o) => `<button class="btn"${L(o, 'data-act="sp-retry"')}>${IC.retry}Retry</button>`;
  const sk = (w, h) => `<span aria-hidden="true" class="sp-sk" style="width:${w};height:${h}"></span>`;
  S.toast = (title) => `<div class="banner ok res-toast" role="status"><span class="b-ico">${IC.ok}</span><div class="grow" style="display:flex;flex-direction:column;gap:2px"><b style="font-weight:600;font-size:13px">${esc(title)}</b></div></div>`;

  S.page = function (p) {
    if (p.live) {
      return `<main style="flex:1;min-width:0;padding:24px 40px;overflow:hidden;display:flex;flex-direction:column;gap:20px" data-res-page="sysprompt"><h1 tabindex="-1">System prompt</h1>
<div data-sc="panel" tabindex="0" role="region" aria-label="System prompt" style="flex:1 1 0;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:16px">${p.body}</div></main>`;
    }
    return `<main id="main" class="s-main s-fill" data-res-page="sysprompt"><div class="s-ph"><div class="s-ph-title"><div class="row" style="gap:10px;flex-wrap:wrap"><h1 tabindex="-1">System prompt</h1></div></div></div>
<div data-sc="panel" tabindex="0" role="region" aria-label="System prompt" style="flex:1 1 0;min-height:0;overflow-y:auto;padding:16px 32px 24px;display:flex;flex-direction:column;gap:16px">${p.body}</div></main>`;
  };

  /* m: {state: default|loading|error, text, isDefault, error (validation message shown), missing (array of keys), saving, previewing,
         formBanner:{title,detail}, preview:{text}|{error}|null, toast, requestId}; o: {live} */
  S.screen = function (m, o) {
    o = o || {};
    if (m.state === 'loading') {
      const body = `<div class="sp-grid" aria-busy="true" role="status" aria-label="System prompt, loading"><section class="res-card">${sk('220px', '18px')}${sk('100%', '380px')}${sk('240px', '30px')}</section><div class="sp-col"><section class="res-card">${sk('120px', '18px')}${sk('100%', '40px')}${sk('100%', '40px')}${sk('100%', '40px')}</section><section class="res-card">${sk('80px', '18px')}${sk('100%', '120px')}</section></div></div>`;
      return S.page({ live: !!o.live, body });
    }
    if (m.state === 'error') {
      const body = banner('err', IC.warn, 'Internal server error', `<span style="font-size:12px" class="muted">Request ID: <code class="mono" style="color:var(--text);font-size:12px">${esc(m.requestId || 'req_01JDA2C8R5HN')}</code></span>`, retryBtn(o));
      return S.page({ live: !!o.live, body });
    }
    const busy = !!m.saving || !!m.previewing || !!(m.restore && m.restore.state === 'restoring');
    const text = m.text;
    const err = m.error;
    const present = (k) => text.includes('{{' + k + '}}');
    let body = '';
    if (m.formBanner) body += banner('err', IC.warn, m.formBanner.title, `<span class="muted" style="font-size:13px">${esc(m.formBanner.detail)}</span>`);
    const tag = m.isDefault ? '<span class="sp-tag">Default</span>' : '<span class="sp-tag custom">Customized</span>';
    const editor = `<section class="res-card" aria-label="Ticket-execution prompt"><div class="row" style="justify-content:space-between;gap:12px"><h2 style="font-size:15px">Ticket-execution prompt</h2>${tag}</div>
<p class="muted" style="font-size:13px">The instructions every new ticket run starts with. Runs already started keep the prompt they were created with.</p>
<div class="field"><label for="sp-ta">System prompt template</label><textarea id="sp-ta" class="sp-ta"${err ? ' aria-invalid="true" aria-describedby="sp-err"' : ''}${L(o, 'data-on="sp"')}${busy ? ' readonly' : ''} rows="18">${esc(text)}</textarea>${err ? `<span id="sp-err" class="sp-err" role="alert">${esc(err)}</span>` : ''}<span class="help">${text.length} of ${S.MAX} characters. Do not put secrets in the template: it is stored in the database.</span></div>
<div class="row" style="gap:8px;flex-wrap:wrap"><button class="btn"${busy ? ' disabled' : ''}${m.previewing ? ' aria-busy="true"' : ''}${L(o, 'data-act="sp-preview"')}>${m.previewing ? 'Previewing…' : 'Preview'}</button><button id="sp-restore" class="btn ghost"${busy ? ' disabled' : ''}${L(o, 'data-act="sp-restore"')}>Restore default</button><span class="grow"></span><button class="btn primary"${busy || err ? ' disabled' : ''}${m.saving ? ' aria-busy="true"' : ''}${L(o, 'data-act="sp-save"')}>${m.saving ? 'Saving…' : 'Save'}</button></div></section>`;
    const ph = `<section class="res-card" aria-label="Placeholders"><h2 style="font-size:15px">Placeholders</h2><p class="muted" style="font-size:13px">Agent Desk fills these in for each run. All three are required.</p><div>${S.PLACEHOLDERS.map((p) => {
      const ok = present(p.key);
      return `<div class="sp-ph"><span class="nm">${esc('{{' + p.key + '}}')}</span><span class="st2${ok ? '' : ' bad'}">${ok ? 'present' : 'missing'}</span><span class="mean">${esc(p.meaning)}</span><span class="smp">Sample: ${esc(p.sample)}</span><button class="btn sm" aria-label="${esc('Insert {{' + p.key + '}}')}"${busy ? ' disabled' : ''}${L(o, 'data-act="sp-insert" data-key="' + p.key + '"')}>${IC.plus}Insert</button></div>`;
    }).join('')}</div></section>`;
    let pv;
    if (m.preview && m.preview.error) pv = `<span class="sp-err" role="alert">${esc(m.preview.error)}</span>`;
    else if (m.preview && m.preview.text != null) pv = `<pre class="sp-pre" aria-label="Rendered prompt">${esc(m.preview.text)}</pre><span class="help">Rendered with sample values. Nothing was saved and no run was created.</span>`;
    else if (m.previewing) pv = `<div aria-busy="true" role="status" aria-label="Rendering preview" style="display:flex;flex-direction:column;gap:8px">${sk('100%', '14px')}${sk('90%', '14px')}${sk('95%', '14px')}</div>`;
    else pv = '<span class="help">Click Preview to see the prompt with sample values. Nothing is saved.</span>';
    const preview = `<section class="res-card" aria-label="Preview"><h2 style="font-size:15px">Preview</h2>${pv}</section>`;
    body += `<div class="sp-grid">${editor}<div class="sp-col">${ph}${preview}</div></div>`;
    let overlay = '';
    if (m.restore) {
      const r = m.restore;
      const rb = r.state === 'restoring';
      overlay = `<div class="overlay" style="z-index:4"><div class="dialog" role="dialog" aria-modal="true" aria-label="Restore the default prompt?" style="width:480px">
<div class="d-b"><h2 style="font-size:18px">Restore the default prompt?</h2><p class="muted" style="font-size:13.5px">Your custom prompt is replaced by the built-in one. This applies to new runs.</p>${r.state === 'error' ? banner('err', IC.warn, 'Could not restore. Nothing was applied.', '<span class="muted" style="font-size:13px">Try again.</span>') : ''}</div>
<div class="d-f"><button class="btn ghost"${rb ? ' disabled' : ''}${L(o, 'data-act="sp-restore-cancel"')}>Cancel</button><button class="btn solid-danger"${rb ? ' disabled aria-busy="true"' : ''}${L(o, 'data-act="sp-restore-ok"')}>${rb ? 'Restoring…' : 'Restore default'}</button></div></div></div>`;
    }
    return S.page({ live: !!o.live, body }) + (m.toast ? S.toast(m.toast) : '') + overlay;
  };

  root.ADSP = S;
  if (typeof module !== 'undefined' && module.exports) module.exports = S;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
