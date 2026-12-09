/* Screens that render the drawn boards as they are: project setup, runs list, run page, Desk, needs-you, index,
   gallery, plain snapshots. The scenario selector lists every board of the family. */
(function () {
  'use strict';
  const AD = window.AD;

  AD.screens.notfound = { title: 'Not found', render: () => AD.notFoundOut() };
  AD.screens.index = {
    title: 'Board index',
    render(ctx) { return ctx.scen === 'live' ? AD.boardOut('Main') : AD.standardState(ctx.scen, {}, 'none'); },
  };
  AD.screens.gallery = {
    title: 'Pagination and paged-list states',
    snaps: () => AD.snapGroup(['Pagination', 'RouteLoading', 'RouteError']),
    render(ctx) { return AD.boardOut(AD.B[ctx.scen] ? ctx.scen : 'Pagination'); },
  };
  AD.screens.snapshot = {
    title: 'Board snapshot',
    render(ctx) { return AD.B[ctx.params.board] ? AD.boardOut(ctx.params.board) : AD.notFoundOut('No board named ' + ctx.params.board); },
  };

  // Project scope: a person sees only projects they may see; anything else is "not found" (never "forbidden").
  function projectGate(ctx) {
    const ok = AD.visibleProjects(ctx.uid, ctx.orgSlug).some((p) => p.id === ctx.params.project);
    return ok ? null : AD.notFoundOut('This project does not exist, or you cannot see it.');
  }
  // Generic family renderer: scenario id = board name; standard states map through `alias`, else the generic markup.
  function family(def, header, alias, extra) {
    return (ctx, name) => {
      const s = ctx.scen;
      if (s !== 'live' && AD.B[s]) return AD.boardOut(s, extra);
      const std = AD.standardState(s, alias, header);
      if (std) return Object.assign(std, extra || {});
      return AD.boardOut(name, extra);
    };
  }

  const SETUP = { 1: 'Setup1NameOnly', 2: 'Setup2', 3: 'Setup3', 4: 'Setup4', ready: 'SetupReady', workspace: 'SetupWorkspace' };
  AD.screens.setup = {
    title: 'New project',
    snaps: () => AD.snapGroup(AD.boardNames(/^Setup/)),
    render(ctx) {
      const name = SETUP[ctx.params.step];
      if (!name) return AD.notFoundOut();
      if (ctx.scen === 'live' && !ctx.perm.createProject) return AD.settingsForbiddenLike();
      return family(null, 'global', {})(ctx, name);
    },
  };
  AD.settingsForbiddenLike = () => ({ header: 'global', h: 900, html: AD.forbiddenMain });

  // Run token usage and estimated cost (run-token-usage-cost spec): its boards are listed first, in their own group.
  const USAGE = /Usage/;
  const USAGE_GROUP = 'Token usage and cost (new, click a run)';
  const usageFirst = (names) => AD.snapGroup(names.filter((n) => USAGE.test(n)), USAGE_GROUP).concat(AD.snapGroup(names.filter((n) => !USAGE.test(n))));
  // The Usage section and its Models table collapse with Show / Hide (same pattern as the Prompt section). Works on every usage board.
  const CHEV = { down: '<path d="M6 9l6 6 6-6"/>', right: '<path d="M9 6l6 6-6 6"/>' };
  AD.acts.disclose = (btn) => {
    const body = document.getElementById(btn.getAttribute('aria-controls'));
    if (!body) return;
    const open = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
    if (body.style.display) body.style.display = open ? 'flex' : 'none';
    btn.firstChild.textContent = open ? 'Hide' : 'Show';
    const svg = btn.querySelector('svg'); if (svg) svg.innerHTML = open ? CHEV.down : CHEV.right;
  };
  const baseEnhance = AD.enhanceBoard;
  AD.enhanceBoard = function (root, name) {
    baseEnhance(root, name);
    if (name && USAGE.test(name)) AD.$$('button[aria-controls^="run-usage-"]', root).forEach((b) => b.setAttribute('data-act', 'disclose'));
  };
  AD.screens.runs = {
    title: 'Runs',
    snaps: () => usageFirst(AD.boardNames(/^Runs/)),
    render(ctx) {
      const g = projectGate(ctx); if (g && !AD.B[ctx.scen]) return g;
      return family(null, 'project', { empty: 'RunsEmpty', loading: 'RunsPageLoading', error: null }, { sample: true })(ctx, 'Runs');
    },
  };
  AD.screens.run = {
    title: 'Run',
    snaps: () => usageFirst(AD.boardNames(/^Run[A-Z]/).filter((n) => AD.B[n].kind === 'run').concat(['RunTranscriptStates'])),
    render(ctx) {
      const g = projectGate(ctx); if (g && !AD.B[ctx.scen]) return g;
      const name = AD.RUN_DEFAULT[ctx.params.n];
      if (!name && !AD.B[ctx.scen]) return AD.notFoundOut('This run does not exist, or you cannot see it.');
      return family(null, 'project', { error: null }, { sample: true })(ctx, name);
    },
  };
  const DESK = { skills: 'DeskSkills', rules: 'DeskRules', setup: 'DeskSetup', agent: 'DeskAgent', members: 'DeskMembers', audit: 'DeskAudit', connections: 'ProjectConnections' };
  const DESK_RE = { skills: /^DeskSkill/, rules: /^DeskRules/, setup: /^DeskSetup/, agent: /^DeskAgent/, members: /^DeskMembers/, audit: /^DeskAudit/, connections: /^ProjectConnections/ };
  const DESK_ALIAS = {
    skills: { empty: 'DeskSkillsEmpty' }, rules: { empty: 'DeskRulesEmpty' },
    setup: { empty: 'DeskSetupVersionsEmpty', loading: 'DeskSetupVersionsLoading', error: 'DeskSetupVersionsError' }, agent: {},
    // Project admin space (rbac-project-admin-space spec): Settings > Members and Settings > Audit log.
    members: { empty: 'DeskMembersEmpty', loading: 'DeskMembersLoading', error: 'DeskMembersError', forbidden: 'DeskMembersForbidden' },
    audit: { empty: 'DeskAuditEmpty', loading: 'DeskAuditLoading', error: 'DeskAuditError' },
    // Project Connections (project-scoped GitHub App spec): project admins only; others get the no-access view.
    connections: { empty: 'ProjectConnectionsEmpty', loading: 'ProjectConnectionsLoading', error: 'ProjectConnectionsError' },
  };
  // Members and Audit log need an admin role on the project (org owner, org admin or admin of this project);
  // member and viewer get the Forbidden page (assignment:read / project-audit:read).
  AD.stripDeskAccess = (html) => html.replace(/<div class="grp-h">Access<\/div>\n<a href="[^"]*"[^>]*>[\s\S]*?Members<\/a>\n<a href="[^"]*"[^>]*>[\s\S]*?Audit log<\/a>\n/, '');
  const projectAdminOf = (ctx) => { const p = ctx.perm || {}; return !!(p.orgAdmin || (p.adminProjects || []).includes(ctx.params.project)); };
  AD.screens.desk = {
    title: 'Desk',
    snaps: (ctx) => AD.snapGroup(AD.boardNames(DESK_RE[ctx.params.tab] || /^Desk/)),
    render(ctx) {
      const name = DESK[ctx.params.tab];
      if (!name) return AD.notFoundOut();
      const g = projectGate(ctx); if (g && !AD.B[ctx.scen]) return g;
      const tab = ctx.params.tab;
      if ((tab === 'members' || tab === 'audit') && ctx.scen === 'live' && !projectAdminOf(ctx)) {
        return tab === 'members' ? AD.boardOut('DeskMembersForbidden') : { header: 'project', h: 900, title: 'No access', html: AD.forbiddenMain };
      }
      if (tab === 'connections' && ctx.scen === 'live' && !projectAdminOf(ctx)) return { header: 'project', h: 900, title: 'No access', html: AD.forbiddenMain };
      // A project admin sees Agent & settings without the Danger zone.
      if (tab === 'agent' && ctx.scen === 'live' && !(ctx.perm || {}).orgAdmin && projectAdminOf(ctx)) return AD.boardOut('DeskAgentProjectAdmin', { sample: true });
      const out = family(null, 'project', DESK_ALIAS[tab], { sample: true })(ctx, name);
      // The side menu's "Access" group (Members, Audit log) shows only to org owner, org admin and admin of this project.
      if (out && out.html && !projectAdminOf(ctx)) out.html = AD.stripDeskAccess(out.html);
      return out;
    },
  };
  AD.screens.needsyou = {
    title: 'Needs you',
    snaps: () => AD.snapGroup(AD.boardNames(/^NeedsYou/)),
    render(ctx) { return family(null, 'global', { empty: 'NeedsYouEmpty' })(ctx, 'NeedsYou'); },
  };
})();
