import type { RunTranscriptEntryDto } from '@agentdesk/contracts';

/*
 * One made-up job (an invoice exporter that has to work with Excel) as each agent's transcript adapter sends it, with a
 * failed command, an edit, a new file and a subagent. The three were recorded from the real CLIs against a scripted
 * model, so the texts are what the runners store.
 */

/** An entry as the store holds it: `call` and `parent` are its call id and the call its subagent was started by. */
export type CliSpec = Pick<RunTranscriptEntryDto, 'kind' | 'text'> &
  Partial<Pick<RunTranscriptEntryDto, 'tool' | 'truncated' | 'failed' | 'format' | 'moreLines' | 'note'>> & {
    call?: string;
    parent?: string;
  };

export const claudeSpecs: CliSpec[] = [
  { kind: 'user', text: 'Review the invoice exporter and make Excel show accented names.' },
  { kind: 'agent', text: "I'll look at the exporter and run the tests first." },
  { kind: 'tool', tool: 'Bash', text: 'cat src/results.txt', call: 'claude-1' },
  {
    kind: 'result',
    text: Array.from({ length: 40 }, (_, i) => `test ${i + 1} passed`).join('\n'),
    truncated: true,
    moreLines: 120,
    call: 'claude-1',
  },
  { kind: 'tool', tool: 'Read', text: 'src/exporter.ts', call: 'claude-2' },
  { kind: 'tool', tool: 'Bash', text: 'ls missing-folder', call: 'claude-3' },
  { kind: 'result', text: 'Read 6 lines', call: 'claude-2' },
  {
    kind: 'result',
    text: "Error: Exit code 2\nls: cannot access 'missing-folder': No such file or directory",
    call: 'claude-3',
    failed: true,
  },
  { kind: 'agent', text: 'The file is written without a byte order mark. Let me check who calls it.' },
  { kind: 'tool', tool: 'Agent', text: 'Find exporter callers', call: 'claude-4' },
  { kind: 'result', text: 'Backgrounded agent', call: 'claude-4' },
  { kind: 'tool', tool: 'Update', text: 'src/exporter.ts', call: 'claude-5' },
  { kind: 'tool', tool: 'Write', text: 'src/exporter.test.ts', call: 'claude-6' },
  {
    kind: 'result',
    text: "Added 2 lines, removed 1 line\n@@ -2,5 +2,6 @@\n \n export async function exportInvoices(path: string, rows: string[][]) {\n   const body = rows.map((r) => r.join(',')).join('\\n');\n-  await writeFile(path, body, 'utf8');\n+  // Excel needs the mark to read accented names.\n+  await writeFile(path, '\\uFEFF' + body, 'utf8');\n }",
    call: 'claude-5',
    format: 'diff',
  },
  {
    kind: 'result',
    text: "Wrote 3 lines\n@@ -1,3 +1,3 @@\n import { test } from 'node:test';\n \n test('starts with a BOM', () => {});",
    call: 'claude-6',
    format: 'diff',
  },
  { kind: 'tool', tool: 'Agent', text: 'Check the docs', call: 'claude-7' },
  { kind: 'result', text: 'Backgrounded agent', call: 'claude-7' },
  {
    kind: 'agent',
    text: '## Done\n\nThe exporter now writes a **UTF-8 BOM**, so Excel shows accented names.\n\n- `billing.ts` and `reports.ts` need no change\n- One new test covers the first three bytes',
  },
  { kind: 'notice', text: '✻ Worked for 48s' },
  { kind: 'notice', text: '● Agent "Find exporter callers" finished · 12s' },
  { kind: 'notice', text: '● Agent "Check the docs" finished · 4s' },
  { kind: 'agent', text: 'The docs need no update.' },
  { kind: 'notice', text: '✻ Worked for 4s' },
  {
    kind: 'user',
    text: '\uFEFFReply as <your answer>, for the **last** run:\n\n- quote the log\n  on its own line\n\n[ERROR]: timeout\n\n<config>\n    <retries>3</retries>\n</config>\n\nSee Https://example.com/a for &#x202E; and &lt; in %USERPROFILE%\\.claude\n\n- **tabbed**\n\tnext line',
  },
  { kind: 'user', text: '! find . -name "*.ts" -o -name "*.tsx"' },
  {
    kind: 'user',
    text: '/dev-review 713\n## Rules\n\n- **never** skip [the conventions](docs/conventions/README.md)\n\nTraceback:\n  File "a.py"\n\n**Check** [http://127.0.0.1:$PORT/health] first\n\n> - **Rule:** x\n>   y',
  },
  {
    kind: 'user',
    text: 'List every caller of `exportInvoices`:\n\n- name the **file** of each\n- say if any strips a BOM',
    parent: 'claude-4',
  },
  { kind: 'agent', text: "I'll search for the callers.", parent: 'claude-4' },
  { kind: 'tool', tool: 'Bash', text: 'grep -rn exportInvoices src', call: 'claude-8', parent: 'claude-4' },
  {
    kind: 'result',
    text: "src/reports.ts:1:import { exportInvoices } from './exporter';\nsrc/exporter.ts:3:export async function exportInvoices(path: string, rows: string[][]) {\nsrc/billing.ts:1:import { exportInvoices } from './exporter';",
    call: 'claude-8',
    parent: 'claude-4',
  },
  { kind: 'tool', tool: 'Read', text: 'src/billing.ts', call: 'claude-9', parent: 'claude-4' },
  { kind: 'result', text: 'Read 1 line', call: 'claude-9', parent: 'claude-4' },
  {
    kind: 'agent',
    text: 'Two files call `exportInvoices`: **billing.ts** and **reports.ts**. Neither strips a BOM.',
    parent: 'claude-4',
  },
  { kind: 'user', text: 'Check the docs folder in the background for mentions of the export.', parent: 'claude-7' },
  { kind: 'tool', tool: 'Bash', text: 'ls docs', call: 'claude-10', parent: 'claude-7' },
  {
    kind: 'result',
    text: "Error: Exit code 2\nls: cannot access 'docs': No such file or directory",
    call: 'claude-10',
    parent: 'claude-7',
    failed: true,
  },
  { kind: 'agent', text: 'There is no docs folder.', parent: 'claude-7' },
];

export const codexSpecs: CliSpec[] = [
  { kind: 'user', text: 'Review the invoice exporter and make Excel show accented names.' },
  { kind: 'agent', text: "I'll look at the exporter and run the tests first." },
  { kind: 'tool', tool: '$', text: 'node --version && cat src/results.txt', call: 'codex-1' },
  {
    kind: 'result',
    text: 'v22.24.0\ntest 1 passed\ntest 2 passed\ntest 3 passed\ntest 4 passed\ntest 5 passed\ntest 6 passed\ntest 7 passed\ntest 8 passed\ntest 9 passed\ntest 10 passed\ntest 11 passed\ntest 12 passed',
    call: 'codex-1',
    note: '✓ • 0ms',
  },
  { kind: 'tool', tool: '$', text: 'ls missing-folder', call: 'codex-2' },
  {
    kind: 'result',
    text: "ls: cannot access 'missing-folder': No such file or directory",
    call: 'codex-2',
    failed: true,
    note: '✗ (2) • 0ms',
  },
  { kind: 'tool', tool: '$', text: 'sed -n 1,20p src/exporter.ts', call: 'codex-3' },
  {
    kind: 'result',
    text: "import { writeFile } from 'node:fs/promises';\n\nexport async function exportInvoices(path: string, rows: string[][]) {\n  const body = rows.map((r) => r.join(',')).join('\\n');\n  await writeFile(path, body, 'utf8');\n}",
    call: 'codex-3',
    note: '✓ • 0ms',
  },
  { kind: 'agent', text: 'The file is written without a byte order mark. Let me check who calls it.' },
  { kind: 'tool', tool: '• Started', text: '`/root/find_callers`', call: 'codex-4' },
  { kind: 'notice', text: '• Completed `/root/find_callers`' },
  { kind: 'notice', text: '• Waited' },
  { kind: 'tool', tool: '• Edited', text: '2 files (+5 -1)', call: 'codex-5' },
  {
    kind: 'result',
    text: "└ src/exporter.test.ts (+3 -0)\n@@ -0,0 +1,3 @@\n+import { test } from 'node:test';\n+\n+test('starts with a BOM', () => {});\n\n└ src/exporter.ts (+2 -1)\n@@ -4,3 +4,4 @@\n   const body = rows.map((r) => r.join(',')).join('\\n');\n-  await writeFile(path, body, 'utf8');\n+  // Excel needs the mark to read accented names.\n+  await writeFile(path, BOM + body, 'utf8');\n }",
    call: 'codex-5',
    format: 'diff',
  },
  {
    kind: 'agent',
    text: '## Done\n\nThe exporter now writes a **UTF-8 BOM**, so Excel shows accented names.\n\n- `billing.ts` and `reports.ts` need no change\n- One new test covers the first three bytes',
  },
  { kind: 'notice', text: 'Worked for 52s' },
  { kind: 'agent', text: "I'll search for the callers.", parent: 'codex-4' },
  { kind: 'tool', tool: '$', text: 'grep -rn exportInvoices src', call: 'codex-6', parent: 'codex-4' },
  {
    kind: 'result',
    text: "src/billing.ts:1:import { exportInvoices } from './exporter';\nsrc/exporter.ts:3:export async function exportInvoices(path: string, rows: string[][]) {\nsrc/reports.ts:1:import { exportInvoices } from './exporter';",
    call: 'codex-6',
    parent: 'codex-4',
    note: '✓ • 0ms',
  },
  {
    kind: 'agent',
    text: 'Two files call `exportInvoices`: **billing.ts** and **reports.ts**. Neither strips a BOM.',
    parent: 'codex-4',
  },
  { kind: 'notice', text: 'Worked for 52s', parent: 'codex-4' },
];

export const geminiSpecs: CliSpec[] = [
  { kind: 'user', text: 'Review the invoice exporter and make Excel show accented names.' },
  { kind: 'agent', text: "I'll look at the exporter and run the tests first." },
  { kind: 'tool', tool: 'Shell', text: 'ls missing-folder', call: 'gemini-1' },
  {
    kind: 'result',
    text: "ls: cannot access 'missing-folder': No such file or directory",
    call: 'gemini-1',
    failed: true,
  },
  { kind: 'tool', tool: 'ReadFile', text: 'src/exporter.ts', call: 'gemini-2' },
  { kind: 'agent', text: 'The file is written without a byte order mark. I will add one and a test.' },
  { kind: 'tool', tool: 'Edit', text: 'src/exporter.ts', call: 'gemini-3' },
  {
    kind: 'result',
    text: "@@ -4,3 +4,3 @@\n   const body = rows.map((r) => r.join(',')).join('\\n');\n-  await writeFile(path, body, 'utf8');\n+  await writeFile(path, BOM + body, 'utf8');\n }",
    call: 'gemini-3',
    format: 'diff',
  },
  { kind: 'tool', tool: 'WriteFile', text: 'src/exporter.test.ts', call: 'gemini-4' },
  {
    kind: 'result',
    text: "@@ -0,0 +1,3 @@\n+import { test } from 'node:test';\n+\n+test('starts with a BOM', () => {});",
    call: 'gemini-4',
    format: 'diff',
  },
  {
    kind: 'agent',
    text: '## Done\n\nThe exporter now writes a **UTF-8 BOM**, so Excel shows accented names.\n\n- One new test covers the first three bytes',
  },
];

export const copilotSpecs: CliSpec[] = [
  { kind: 'user', text: 'Review the invoice exporter and make Excel show accented names.' },
  { kind: 'agent', text: "I'll look at the exporter and run the tests first." },
  { kind: 'tool', tool: 'bash', text: 'ls missing-folder', call: 'copilot-1' },
  {
    kind: 'result',
    text: "ls: cannot access 'missing-folder': No such file or directory",
    call: 'copilot-1',
    failed: true,
  },
  { kind: 'tool', tool: 'view', text: 'src/exporter.ts', call: 'copilot-2' },
  { kind: 'agent', text: 'The file is written without a byte order mark. I will add one and a test.' },
  { kind: 'tool', tool: 'edit', text: 'src/exporter.ts', call: 'copilot-3' },
  {
    kind: 'result',
    text: "@@ -4,3 +4,3 @@\n   const body = rows.map((r) => r.join(',')).join('\\n');\n-  await writeFile(path, body, 'utf8');\n+  await writeFile(path, BOM + body, 'utf8');\n }",
    call: 'copilot-3',
    format: 'diff',
  },
  { kind: 'tool', tool: 'create', text: 'src/exporter.test.ts', call: 'copilot-4' },
  {
    kind: 'result',
    text: "@@ -1,0 +1,3 @@\n+import { test } from 'node:test';\n+\n+test('starts with a BOM', () => {});",
    call: 'copilot-4',
    format: 'diff',
  },
  {
    kind: 'agent',
    text: '## Done\n\nThe exporter now writes a **UTF-8 BOM**, so Excel shows accented names.\n\n- One new test covers the first three bytes',
  },
];

export const opencodeSpecs: CliSpec[] = [
  { kind: 'user', text: 'Review the invoice exporter and make Excel show accented names.' },
  { kind: 'agent', text: "I'll look at the exporter and run the tests first." },
  { kind: 'tool', tool: '$', text: 'node --version && cat src/results.txt', call: 'opencode-1' },
  {
    kind: 'result',
    text: 'v22.24.0\ntest 1 passed\ntest 2 passed\ntest 3 passed\ntest 4 passed\ntest 5 passed\ntest 6 passed\ntest 7 passed\ntest 8 passed\ntest 9 passed\ntest 10 passed\ntest 11 passed\ntest 12 passed',
    call: 'opencode-1',
  },
  { kind: 'tool', tool: '→ Read', text: 'src/exporter.ts', call: 'opencode-2' },
  { kind: 'tool', tool: '$', text: 'ls missing-folder', call: 'opencode-3' },
  {
    kind: 'result',
    text: "ls: cannot access 'missing-folder': No such file or directory",
    call: 'opencode-3',
    failed: true,
    note: 'Exit code: 2',
  },
  { kind: 'agent', text: 'The file is written without a byte order mark. Let me check who calls it.' },
  { kind: 'tool', tool: 'General Subagent —', text: 'Find exporter callers', call: 'opencode-4' },
  { kind: 'tool', tool: '← Edit', text: 'src/exporter.ts', call: 'opencode-5' },
  {
    kind: 'result',
    text: "@@ -1,6 +1,7 @@\n import { writeFile } from 'node:fs/promises';\n \n export async function exportInvoices(path: string, rows: string[][]) {\n   const body = rows.map((r) => r.join(',')).join('\\n');\n-  await writeFile(path, body, 'utf8');\n+  // Excel needs the mark to read accented names.\n+  await writeFile(path, BOM + body, 'utf8');\n }",
    call: 'opencode-5',
    format: 'diff',
  },
  { kind: 'tool', tool: '# Wrote', text: 'src/exporter.test.ts', call: 'opencode-6' },
  {
    kind: 'result',
    text: "@@ -1,4 +1,4 @@\n import { test } from 'node:test';\n \n test('starts with a BOM', () => {});",
    call: 'opencode-6',
    format: 'diff',
  },
  { kind: 'tool', tool: '# Todos', text: '', call: 'opencode-7' },
  { kind: 'result', text: '[✓] Write the BOM\n[•] Add a test', call: 'opencode-7' },
  {
    kind: 'agent',
    text: '## Done\n\nThe exporter now writes a **UTF-8 BOM**, so Excel shows accented names.\n\n- `billing.ts` and `reports.ts` need no change\n- One new test covers the first three bytes',
  },
  { kind: 'notice', text: 'Build · org/model-a · 48.2s' },
  { kind: 'notice', text: '↳ General finished · Find exporter callers' },
  {
    kind: 'agent',
    text: '## Done\n\nThe exporter now writes a **UTF-8 BOM**, so Excel shows accented names.\n\n- `billing.ts` and `reports.ts` need no change\n- One new test covers the first three bytes',
  },
  { kind: 'notice', text: 'Build · org/model-a · 51.7s' },
  {
    kind: 'user',
    text: 'List every caller of `exportInvoices`:\n\n- name the **file** of each\n- say if any strips a BOM',
    parent: 'opencode-4',
  },
  { kind: 'agent', text: "I'll search for the callers.", parent: 'opencode-4' },
  {
    kind: 'tool',
    tool: '✱ Grep',
    text: '"exportInvoices" in src (3 matches)',
    call: 'opencode-8',
    parent: 'opencode-4',
  },
  {
    kind: 'agent',
    text: 'Two files call `exportInvoices`: **billing.ts** and **reports.ts**. Neither strips a BOM.',
    parent: 'opencode-4',
  },
  { kind: 'notice', text: 'General · org/model-a · 12.4s', parent: 'opencode-4' },
];

/** A run saved before the runner drew the conversation itself: raw notices and commands as a person's messages, no output. */
export const oldSpecs: CliSpec[] = [
  {
    kind: 'user',
    text: '<command-message>dev-build</command-message>\n<command-name>/dev-build</command-name>\n<command-args>fix the export for Excel</command-args>',
  },
  { kind: 'agent', text: 'I will check who calls the exporter first.' },
  { kind: 'tool', tool: 'Bash', text: 'dotnet test' },
  {
    kind: 'tool',
    tool: 'Agent',
    text: '{"description":"Find exporter callers","prompt":"List every caller of exportInvoices and say if any str',
    truncated: true,
  },
  {
    kind: 'user',
    text: '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "Find exporter callers" finished</summary>\n<result>**Two files** call `exportInvoices`:\n\n- `billing.ts`\n- `reports.ts`\n\nNeither strips a BOM.</result>\n<usage><duration_ms>4200</duration_ms></usage>\n</task-notification>',
  },
  { kind: 'user', text: 'Also check the README.' },
  { kind: 'agent', text: 'The README needs no change.' },
];
