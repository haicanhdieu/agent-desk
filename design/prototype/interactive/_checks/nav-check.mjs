// Headless Chromium check of the navigation: the side menu is the only navigation (no top-bar tab strip). Run:  node design/prototype/interactive/_checks/nav-check.mjs
// Needs playwright-core (found in the repo's node_modules, read-only) and an installed headless Chromium. Screenshots go to ./nav/.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(process.env.PW_CORE_DIR || '/Users/minhtrucnguyen/working/ntm/agent-desk/node_modules/.pnpm/playwright-core@1.65.0/node_modules/');
const { chromium } = require('playwright-core');
const shell = fs.readdirSync(path.join(process.env.HOME, 'Library/Caches/ms-playwright')).filter((d) => d.startsWith('chromium_headless_shell')).sort().reverse()
  .map((d) => path.join(process.env.HOME, 'Library/Caches/ms-playwright', d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell')).find((f) => fs.existsSync(f));
const URL0 = pathToFileURL(path.join(here, '../index.html')).href;
const OUT = path.join(here, 'nav');
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: shell });
const errs = [];
let fails = 0, passes = 0;
const ok = (c, msg) => { if (c) passes++; else { fails++; console.log('FAIL: ' + msg); } };
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

async function fresh() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await ctx.newPage();
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('PAGEERR ' + e.message));
  await p.goto(URL0 + '#/signin');
  await p.waitForSelector('#pc-persona');
  return p;
}
async function login(p, persona, hash) {
  await p.goto(URL0 + '#/signin'); await p.evaluate(() => AD.acts.signout && 0);
  await p.selectOption('#pc-persona', persona);
  await p.click('a.btn.primary.lg');
  await p.waitForTimeout(150);
  if (hash) { await p.evaluate((h) => { location.hash = h; }, hash); await p.waitForTimeout(150); }
}
const go = async (p, hash) => { await p.evaluate((h) => { location.hash = h; }, hash); await p.waitForTimeout(120); };
const tabs = (p) => p.$$eval('header.top nav.tabs a', (as) => as.map((a) => a.textContent.trim()));
const activeTab = (p) => p.$$eval('header.top nav.tabs a[aria-current="page"]', (as) => as.map((a) => a.textContent.trim().replace(/\s*\d+ needs you$/, '')));
const hdrCount = (p) => p.$$eval('header.top', (h) => h.length);
const shot = (p, name) => p.screenshot({ path: path.join(OUT, name + '.png') });
const crumbs = (p) => p.$$eval('header.top .switch', (b) => b.map((x) => x.textContent.trim()));
const hash = (p) => p.evaluate(() => location.hash.split('?')[0].replace(/^#\/side/, '#'));
const openOrg = async (p) => { await p.click('header.top button.switch[data-menu="org"]'); await p.waitForSelector('header.top .pop'); };
const menuItems = (p) => p.$$eval('header.top .pop [role=menuitem]', (a) => a.map((x) => x.innerText.trim().replace(/\s+/g, ' ')));
const menuSecs = (p) => p.$$eval('header.top .pop .sec-h', (a) => a.map((x) => x.textContent.trim()));

/* ---- 6. every board: exactly one bar (or none where the board is drawn without one), none doubled ---- */
{
  const p = await fresh();
  await login(p, 'kim-hale');
  const names = await p.evaluate(() => Object.keys(AD.B));
  const NONE = new Set(['Main', 'SignIn', 'SignInNoInvitation', 'SignInPhone', 'SignInProofOfConcept', 'SignInMethods', 'SignInSigningIn', 'SignInError', 'SignInEmailUsed', 'Pagination']);
  const bad = [];
  for (const n of names) {
    const r = await p.evaluate((n) => AD.boardRoute(n), n);
    await p.evaluate(([path, q]) => { location.hash = AD.href(path, q); }, [r.path, r.q]);
    await p.waitForTimeout(25);
    const info = await p.evaluate(() => ({ bars: document.querySelectorAll('header.top').length, inner: document.querySelectorAll('#stage .app .app, #stage header.top header.top').length, hash: location.hash }));
    // sign-in boards sign the user out? no: they are public and just draw the board
    const want = NONE.has(n) ? 0 : 1;
    if (info.bars !== want || info.inner) bad.push(`${n}: ${info.bars} bar(s) at ${info.hash}`);
  }
  ok(bad.length === 0, 'board bars: ' + bad.join(' | '));
  console.log(`boards checked: ${names.length}`);
  await p.context().close();
}

/* ---- 7. screenshot of a few more screens for the record ---- */
{
  const p = await fresh();
  await login(p, 'kim-hale', '/o/harbor-labs/p/invoicer-api/desk/skills');
  await shot(p, '70-desk-owner');
  await go(p, '/o/harbor-labs/settings/invitations'); await shot(p, '71-invitations-owner');
  await p.context().close();
}

/* ---- 8. platform admin area (platform-admin-dashboard spec) ---- */
{
  const p = await fresh();
  await login(p, 'ops-admin', '/platform/orgs/new');
  await p.evaluate(() => AD.controls.collapse(true)); // the controls panel would cover row actions
  await openOrg(p); await p.click('header.top .pop [role=menuitem]:has-text("Platform")'); await p.waitForTimeout(150);
  eq(await hash(p), '#/platform/orgs', 'Platform admin menu item opens the directory');
  eq(await hdrCount(p), 1, 'platform: one bar'); eq(await tabs(p), [], 'platform: no tab strip in the top bar');
  eq(await p.$$eval('nav.s-menu a', (a) => a.map((x) => x.textContent.trim())), ['Organizations', 'Platform admins', 'Capacity', 'System prompt', 'Audit log'], 'platform directory: the side menu holds the sections');
  eq(await p.$$eval('main tbody tr', (r) => r.length), 5, 'directory: 5 orgs');
  await shot(p, '80-platform-orgs');
  await p.fill('#oq', 'blue'); await p.waitForTimeout(450);
  eq(await p.$$eval('main tbody tr', (r) => r.length), 1, 'directory search filters');
  await p.fill('#oq', 'zzz'); await p.waitForTimeout(450);
  ok(await p.$('main h3:text-is("No organizations match")'), 'directory: no match state');
  await p.click('[data-act="pdir-clear"]'); await p.waitForTimeout(120);
  await p.click('main tbody a:text-is("Harbor Labs")'); await p.waitForTimeout(120);
  ok(/^#\/platform\/orgs\/[0-9a-f-]+$/.test(await hash(p)), 'directory row opens the detail');
  // suspend: empty reason is refused, then suspended with a reason
  await p.click('[data-act="porg-status-open"]'); await p.click('[data-act="porg-status"]'); await p.waitForTimeout(80);
  ok(await p.$('.ferr:text-is("Enter a reason.")'), 'suspend: reason required');
  await p.fill('#sr', 'Security review'); await p.click('[data-act="porg-status"]'); await p.waitForTimeout(900);
  ok(await p.$('main .banner.warn'), 'suspended banner'); ok(await p.$('main button:text-is("Reactivate organization")'), 'Reactivate button');
  await shot(p, '81-platform-org-suspended');
  // members: add a project assignment, then remove it
  await go(p, (await hash(p)) + '/members');
  await p.click('main button[aria-label="Actions for Kim Hale"]'); await p.click('[data-act="pm-assign-open"]');
  await p.click('[data-act="pa-mode"][data-v="project"]'); await p.click('[data-act="pm-assign"]'); await p.waitForTimeout(900);
  ok((await p.innerText('main tbody tr:first-child')).includes('Member (invoicer-api)'), 'assignment added');
  await p.click('main button[aria-label="Actions for Kim Hale"]'); await p.click('[data-act="pm-remove-open"][data-scope="invoicer-api"]'); await p.click('[data-act="pm-remove"]'); await p.waitForTimeout(900);
  ok(!(await p.innerText('main tbody tr:first-child')).includes('invoicer-api'), 'assignment removed');
  // audit: View audit log filters to the org with a removable chip
  await p.click('main a:has-text("View audit log")'); await p.waitForTimeout(120);
  ok((await p.innerText('main')).includes('Organization: Harbor Labs'), 'audit org chip');
  ok((await p.innerText('main tbody tr:first-child')).includes('removed Kim Hale'), 'audit: newest entry first');
  await shot(p, '82-platform-audit-org');
  await p.click('[data-act="paud-chip-x"]'); await p.waitForTimeout(120);
  ok(!(await p.innerText('main')).includes('Organization: Harbor Labs'), 'chip removed');
  // admins: revoke Priya, then Morgan is the last working admin
  await go(p, '/platform/admins');
  await p.click('button[aria-label="Revoke platform access for priya.natarajan@agentdesk.example"]'); await p.click('[data-act="padm-revoke"]'); await p.waitForTimeout(900);
  ok(await p.$('button[aria-label="Revoke platform access for morgan.avery@agentdesk.example"][disabled]'), 'last working admin: Revoke disabled');
  await p.click('[data-act="padm-add-open"]'); await p.fill('#pe', 'jo.marsh@example.com'); await p.click('[data-act="padm-add"]'); await p.waitForTimeout(900);
  ok(await p.$('.ferr:text-is("No account has this email yet.")'), 'add: no account');
  await p.fill('#pe', 'jordan.wu@harborlabs.dev'); await p.click('[data-act="padm-add"]'); await p.waitForTimeout(900);
  eq(await p.$$eval('main tbody tr', (r) => r.length), 3, 'add: new row');
  await shot(p, '83-platform-admins');
  // a member of the suspended org sees the fixed message; the switcher marks it
  await p.evaluate(() => AD.controls.setPersona('kim-hale')); await go(p, '/o/harbor-labs/settings/members');
  ok(await p.$('main h1:text-is("This organization is suspended")'), 'suspended org page for a member');
  eq(await tabs(p), [], 'suspended page: no tabs');
  await openOrg(p); ok((await menuItems(p)).includes('Harbor Labs Suspended'), 'switcher marks the suspended org');
  await shot(p, '84-org-suspended-switcher');
  await go(p, '/platform/admins');
  ok(await p.$('main h1:text-is("You don\'t have access")'), 'non-admin: platform forbidden');
  await p.context().close();
}

/* ---- 9. platform: Edit organization (name, URL with confirm, taken URL, suspended org, old link not found) ---- */
{
  const p = await fresh();
  await login(p, 'ops-admin', '/platform/orgs');
  await p.evaluate(() => AD.controls.collapse(true));
  const hl = await p.evaluate(() => AD.platformOrgId('harbor-labs'));
  const bf = await p.evaluate(() => AD.platformOrgId('bluefin-health'));
  await go(p, '/platform/orgs/' + hl);
  eq(await p.$$eval('main button.btn, main a.row', (b) => b.slice(0, 3).map((x) => x.textContent.trim())), ['Edit organization', 'Suspend organization', 'View audit log'], 'detail header actions order');
  await p.click('[data-act="porg-edit-open"]');
  ok(await p.$('#pe-save[disabled]'), 'edit: Save disabled until changed');
  eq(await p.$eval('#en', (i) => i.value), 'Harbor Labs', 'edit: name prefilled');
  // rename only: no confirm, toast, header and side-menu group show the new name
  await p.fill('#en', 'Harbor Labs Group'); ok(!(await p.$('#pe-save[disabled]')), 'edit: Save enabled after a change');
  await p.click('#pe-save'); await p.waitForTimeout(900);
  eq(await p.$eval('main h1', (h) => h.textContent.trim()), 'Harbor Labs Group', 'rename: header');
  ok((await p.innerText('nav.subnav')).includes('Harbor Labs Group'), 'rename: side-menu group');
  // URL: taken slug, then confirm with Cancel keeping the input, then change
  await p.click('[data-act="porg-edit-open"]'); await p.fill('#es', 'northwind'); await p.click('#pe-save');
  ok(await p.$('h2:text-is("Change the organization URL?")'), 'URL change asks to confirm');
  await p.click('[data-act="porg-edit-back"]');
  eq(await p.$eval('#es', (i) => i.value), 'northwind', 'confirm Cancel keeps the input');
  await p.click('#pe-save'); await p.click('[data-act="porg-edit-confirm"]'); await p.waitForTimeout(900);
  ok(await p.$('.ferr:text-is("This URL is taken. Try another.")'), 'taken URL error at the field');
  await p.fill('#es', '-bad-'); await p.click('#pe-save');
  ok(await p.$('.ferr:text-is("Use lowercase letters, numbers and dashes, with no dash at the start or end.")'), 'URL format error');
  await p.fill('#es', 'harbor-group'); await p.click('#pe-save'); await p.click('[data-act="porg-edit-confirm"]'); await p.waitForTimeout(900);
  ok((await p.innerText('main')).includes('/o/harbor-group'), 'new URL on the detail');
  eq(await hash(p), '#/platform/orgs/' + hl, 'detail URL keeps the org id');
  await shot(p, '85-platform-org-edited');
  await go(p, '/platform/orgs');
  ok((await p.innerText('main tbody')).includes('Harbor Labs Group'), 'directory row shows the new name');
  await go(p, '/platform/audit');
  ok((await p.innerText('main tbody tr:first-child')).includes('changed the URL of Harbor Labs Group from /o/harbor-labs to /o/harbor-group'), 'platform audit: org edit entry');
  // suspended org stays editable and stays suspended
  await go(p, '/platform/orgs/' + bf); await p.click('[data-act="porg-edit-open"]'); await p.fill('#en', 'Bluefin Health Co'); await p.click('#pe-save'); await p.waitForTimeout(900);
  ok((await p.innerText('main')).includes('Bluefin Health Co') && await p.$('main .banner.warn'), 'edit on a suspended org; still suspended');
  // a member: old link not found, new link opens, the org audit shows the edit marked Platform admin
  await p.evaluate(() => AD.controls.setPersona('kim-hale')); await go(p, '/o/harbor-labs/projects');
  ok(await p.$('main h1:text-is("Not found")'), 'old /o/<slug> shows not found');
  await go(p, '/o/harbor-group/settings/audit');
  ok((await p.innerText('main tbody tr:first-child')).includes('changed the organization URL from /o/harbor-labs to /o/harbor-group'), 'org audit: URL change');
  ok((await p.innerText('main tbody tr:first-child')).includes('Platform admin'), 'org audit: marked Platform admin');
  await shot(p, '86-org-audit-platform-edit');
  await p.context().close();
}

/* ---- 10. the side menu is the only navigation: no tab strip anywhere, the menus follow the app (apps/web nav.ts) ---- */
const menuLinks = (p) => p.$$eval('nav.s-menu a', (a) => a.map((x) => x.textContent.trim().replace(/\s+/g, ' ').replace(/\s*\d+ needs you$/, '')));
{
  const MENUS = [
    ['kim-hale', '/o/harbor-labs/projects', ['Projects', 'Members', 'Invitations', 'Audit log', 'General', 'Resources']],
    ['mira-chen', '/o/harbor-labs/projects', ['Projects']],
    ['kim-hale', '/o/harbor-labs/p/invoicer-api/runs', ['All projects', 'Runs', 'Routing rules', 'Skills', 'Workspace setup', 'Agents', 'Repository connection', 'Limits', 'Members', 'Audit log', 'Delete project']],
    ['ops-admin', '/platform/orgs', ['Organizations', 'Platform admins', 'Capacity', 'System prompt', 'Audit log']],
  ];
  for (const [persona, route, want] of MENUS) {
    const p = await fresh();
    await login(p, persona, route);
    eq(await hdrCount(p), 1, persona + ' one bar at ' + route);
    eq(await tabs(p), [], persona + ' no tab strip at ' + route);
    const got = await menuLinks(p);
    eq(got.filter((x) => want.includes(x)), want, persona + ' side menu at ' + route);
    eq(await hash(p), '#' + route, persona + ' stays on ' + route);
    ok(/^#\/side\//.test(await p.evaluate(() => location.hash)), 'plain address opens in the side menu shell at ' + route);
    await p.context().close();
  }
  { // a platform admin who is also an org admin: Manage in Platform, then back
    const p = await fresh();
    await login(p, 'priya-natarajan');
    await p.evaluate(() => AD.controls.collapse(true));
    const hl = await p.evaluate(() => AD.platformOrgId('harbor-labs'));
    eq(await hash(p), '#/o/harbor-labs/projects', 'dual role lands on the org');
    await p.click('nav.s-menu a:has-text("Manage in Platform")'); await p.waitForTimeout(150);
    eq(await hash(p), '#/platform/orgs/' + hl, 'Manage in Platform opens the platform org');
    eq(await menuLinks(p), ['Organizations', 'Overview', 'Projects', 'Members', 'Invitations'], 'platform org side menu');
    eq(await tabs(p), [], 'platform org: no tab strip');
    await shot(p, '90-platform-org-side-menu');
    await p.context().close();
  }
  { // Capacity and Resources are reached through the side menu
    const p = await fresh();
    await login(p, 'ops-admin', '/platform/orgs');
    await p.evaluate(() => AD.controls.collapse(true));
    await p.click('nav.s-menu a:has-text("Capacity")'); await p.waitForTimeout(200);
    eq(await hash(p), '#/platform/capacity', 'Capacity from the side menu');
    ok(await p.$('main h1:text-is("Capacity")'), 'Capacity page');
    eq(await p.$$eval('.res-legend', (l) => l.length), 1, 'Capacity: one legend');
    await shot(p, '91-capacity');
    await p.context().close();
  }
  { // the legend appears once per view and every bar has the tick
    const p = await fresh();
    await login(p, 'kim-hale', '/o/harbor-labs/settings/resources');
    eq(await p.$$eval('.res-legend', (l) => l.length), 1, 'Resources: one legend');
    ok((await p.$$eval('.res-bar .res-mark', (m) => m.length)) >= 6, 'Resources: guaranteed tick on the bars');
    await shot(p, '92-resources');
    await p.context().close();
  }
  { // Agent & settings is three menu items (Agents, Repository connection, Limits), no tab strip and no Agent & settings item
    const p = await fresh();
    await login(p, 'kim-hale', '/o/harbor-labs/p/invoicer-api/runs');
    await p.evaluate(() => AD.controls.collapse(true));
    ok(!(await menuLinks(p)).includes('Agent & settings'), 'project menu has no Agent & settings item');
    await p.click('nav.s-menu a:has-text("Limits")'); await p.waitForTimeout(250);
    eq(await p.evaluate(() => location.hash), '#/side/o/harbor-labs/p/invoicer-api/desk/agent?tab=limits', 'Limits opens the agent page on the Limits destination');
    eq(await p.$$eval('main h1', (h) => h.map((x) => x.textContent)), ['Limits'], 'Limits page title');
    eq(await p.$$eval('nav.s-menu a[aria-current="page"]', (a) => a.map((x) => x.textContent.trim())), ['Limits'], 'Limits is the current menu item');
    eq(await p.$$eval('[role="tablist"][aria-label="Agent and project settings"]', (t) => t.length), 0, 'no tab strip on the agent page');
    await shot(p, '93-limits-from-menu');
    await p.click('nav.s-menu a:has-text("Repository connection")'); await p.waitForTimeout(250);
    eq(await p.$$eval('main h1', (h) => h.map((x) => x.textContent)), ['Repository connection'], 'Repository connection title');
    await p.click('nav.s-menu a:has-text("Agents")'); await p.waitForTimeout(250);
    eq(await p.$$eval('main h1', (h) => h.map((x) => x.textContent)), ['Agents'], 'Agents title');
    await p.context().close();
  }
  { // the run page crumbs (known failures that already exist on main; not fixed here)
    const p = await fresh();
    await login(p, 'priya-natarajan', '/o/harbor-labs/p/invoicer-api/runs/62');
    eq(await p.$$eval('header.top nav[aria-label="Breadcrumb"] a', (a) => a.map((x) => x.textContent.trim().replace(/\s+/g, ' '))), ['Runs 1'], 'Run page crumb links');
    eq(await p.$$eval('header.top nav[aria-label="Breadcrumb"] a, header.top nav[aria-label="Breadcrumb"] [aria-current="page"]', (a) => a.map((x) => x.textContent.trim().replace(/\s+/g, ' '))), ['Runs 1', 'Run 62'], 'run page crumbs');
    eq(await p.$$eval('header.top [aria-current="page"]', (a) => a.map((x) => x.textContent.trim())), ['Run 62'], 'run crumb is the current page');
    await p.context().close();
  }
}

{ // every new Shell board is reachable: its route renders it and the Scenario selector lists it
  const p = await fresh();
  await login(p, 'priya-natarajan');
  const names = await p.evaluate(() => Object.keys(AD.B).filter((n) => /Shell/.test(n)));
  const bad = [];
  for (const n of names) {
    const r = await p.evaluate((n) => AD.boardRoute(n), n);
    await p.evaluate(([path, q]) => { location.hash = AD.href(path, q); }, [r.path, r.q]);
    await p.waitForTimeout(60);
    const opts = await p.$$eval('#pc-scen option', (o) => o.map((x) => x.value));
    if (!opts.includes(n)) bad.push(n + ' not in Scenario selector at ' + r.path);
    if ((await hdrCount(p)) !== 1) bad.push(n + ' bars');
  }
  ok(bad.length === 0, 'Shell boards reachable: ' + bad.join(' | '));
  console.log(`shell boards checked: ${names.length}`);
  await p.context().close();
}

console.log(`passed ${passes}, failed ${fails}`);
console.log('console errors:', errs.length ? errs : 'none');
await browser.close();
process.exit(fails || errs.length ? 1 : 0);
