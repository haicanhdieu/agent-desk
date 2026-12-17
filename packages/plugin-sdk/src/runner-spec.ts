import { z } from 'zod';

/** A file inside the plugin's `runner/` dir: relative, never absolute and never climbing out of it. */
const RunnerFile = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), 'must be relative to the runner dir');

/**
 * The contents of a plugin's `runner/runner.json`: how the run image installs the agent CLI, which config files it
 * copies to which paths, and which scripts the runner calls. File names are relative to the plugin's `runner/` dir.
 */
export const AgentRunnerSpec = z.object({
  install: z.object({
    package: z.string().min(1),
    version: z.string().min(1),
    /** The expected digest of the package tarball; the install step refuses a mismatch. */
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex characters')
      .optional(),
    bin: z.string().min(1),
    /** Files that must exist after the install with this digest; a path is relative to the install prefix. */
    verify: z
      .array(
        z.object({
          path: RunnerFile,
          sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex characters'),
        }),
      )
      .optional(),
  }),
  managedConfigs: z.array(z.object({ file: RunnerFile, target: z.string().min(1) })),
  scripts: z.object({
    hook: RunnerFile,
    transcript: RunnerFile,
    commands: RunnerFile,
    prepare: RunnerFile,
    /** Maps hook input to activity wire lines; absent when the agent reports no activity. */
    activity: RunnerFile.optional(),
    pluginsInstall: RunnerFile.optional(),
  }),
  /** Terminal hints for the run page; shape is owned by the plugin and the host. */
  terminal: z.unknown().optional(),
  skillFolder: z.string().min(1).optional(),
});
export type AgentRunnerSpec = z.infer<typeof AgentRunnerSpec>;
