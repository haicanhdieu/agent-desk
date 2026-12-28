import { z } from 'zod';
import { pageOf } from './page';

export const NETWORK_RULES_MAX = 500;
export const NETWORK_RULE_MAX_CHARS = 1000;

export const NetworkLevel = z.enum(['none', 'limited', 'full']);
export type NetworkLevel = z.infer<typeof NetworkLevel>;

/** The profiles of a runner, one per phase of a run. Each value is also the name of its container. */
export const NetworkProfile = z.enum(['setup', 'agent']);
export type NetworkProfile = z.infer<typeof NetworkProfile>;

export interface NetworkRule {
  /** Lower case, without "*.". */
  host: string;
  /** "*.host". */
  subdomains: boolean;
  /** A part ['*'] is one whole part. */
  path: null | { parts: readonly (readonly string[])[]; below: boolean; trailingSlash: boolean };
}

export type RuleProblem = 'scheme' | 'port' | 'ip' | 'bare_wildcard' | 'wildcard' | 'query' | 'other';

const PROBLEM_TEXT: Record<RuleProblem, string> = {
  scheme: 'Leave out https://.',
  port: 'Leave out the port.',
  ip: 'Use a domain name, not an IP address.',
  bare_wildcard: 'Name a site, or choose Full.',
  wildcard: 'Use * only as the first part of a domain or as a whole part of a path.',
  query: 'Leave out everything from ? or #.',
  other: 'Use a domain, with an optional path.',
};

const HOST_MAX_CHARS = 253;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Checked before lower-casing, which would fold some non-ASCII letters into ASCII ones. */
const HOST_CHARS = /^[A-Za-z0-9.-]+$/;
const PRINTABLE_ASCII = /^[\x21-\x7e]*$/;

function hasControlChar(text: string): boolean {
  return [...text].some((c) => c.charCodeAt(0) < 0x20 || (c.charCodeAt(0) >= 0x7f && c.charCodeAt(0) <= 0x9f));
}

/** One decoded piece of a path, or null when it can be read two ways. */
function decodePiece(raw: string): string | null {
  let piece: string;
  try {
    piece = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (piece === '' || piece === '.' || piece === '..') return null;
  return /[\\;#?%]/.test(piece) || hasControlChar(piece) ? null : piece;
}

/** Path of a request or rule, before any "?". Splits at "/", then each part at "%2F", decodes once. Null: it can be read two ways. */
export function decodePath(path: string): { parts: string[][]; trailingSlash: boolean } | null {
  if (!path.startsWith('/')) return null;
  const segments = path.slice(1).split('/');
  const trailingSlash = segments.length > 1 && segments.at(-1) === '';
  if (trailingSlash || path === '/') segments.pop();
  const parts: string[][] = [];
  for (const segment of segments) {
    const pieces: string[] = [];
    for (const raw of segment.split(/%2f/i)) {
      const piece = decodePiece(raw);
      if (piece === null) return null;
      pieces.push(piece);
    }
    parts.push(pieces);
  }
  return { parts, trailingSlash };
}

function isIpAddress(authority: string): boolean {
  // Two colons or a bracket is IPv6; a domain has neither.
  if (authority.startsWith('[') || authority.split(':').length > 2) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}(?::\d*)?$/.test(authority);
}

function isHost(host: string): boolean {
  const labels = host.split('.');
  return (
    host.length <= HOST_MAX_CHARS &&
    labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    // URL parsers and resolvers read a last label that is a number, decimal or hex, as an IP address.
    !/^(\d+|0x[0-9a-f]*)$/.test(labels.at(-1) ?? '')
  );
}

function parseRulePath(path: string): NetworkRule['path'] {
  // "%2A" would decode into a wildcard nobody typed.
  if (!PRINTABLE_ASCII.test(path) || /%2a/i.test(path)) return null;
  const decoded = decodePath(path);
  if (!decoded) return null;
  const { parts, trailingSlash } = decoded;
  const last = parts.at(-1);
  const below = !trailingSlash && last?.length === 1 && last[0] === '*';
  return { parts: below ? parts.slice(0, -1) : parts, below, trailingSlash };
}

/** One trimmed, non-blank line. The first problem found is the one reported. */
export function parseNetworkRule(
  line: string,
): { ok: true; text: string; rule: NetworkRule } | { ok: false; problem: RuleProblem } {
  const fail = (problem: RuleProblem) => ({ ok: false as const, problem });
  if (line.includes('://')) return fail('scheme');
  if (/[?#]/.test(line)) return fail('query');
  const slash = line.indexOf('/');
  const authority = slash === -1 ? line : line.slice(0, slash);
  const rawPath = slash === -1 ? '' : line.slice(slash);
  if (authority === '*') return fail('bare_wildcard');
  if (isIpAddress(authority)) return fail('ip');
  if (authority.includes(':')) return fail('port');

  const subdomains = authority.startsWith('*.');
  const name = subdomains ? authority.slice(2) : authority;
  // A "*" in a path must be the whole part between two "/".
  const inPath = rawPath.split('/').some((part) => part !== '*' && part.includes('*'));
  if (name.includes('*') || inPath) return fail('wildcard');
  if (!HOST_CHARS.test(name)) return fail('other');
  const host = name.toLowerCase();
  if (!isHost(host)) return fail('other');

  const path = rawPath === '' ? null : parseRulePath(rawPath);
  if (rawPath !== '' && !path) return fail('other');
  return { ok: true, text: `${subdomains ? '*.' : ''}${host}${rawPath}`, rule: { host, subdomains, path } };
}

/** What is stored and returned: rules already normalised. */
export const RunnerNetworkAccess = z.strictObject({
  level: NetworkLevel,
  allowedRules: z.array(z.string()),
  allowPackageManagers: z.boolean(),
});
export type RunnerNetworkAccess = z.infer<typeof RunnerNetworkAccess>;

/** One full setting per profile, every key required. */
export const RunnerNetworkProfiles = z.record(NetworkProfile, RunnerNetworkAccess);
export type RunnerNetworkProfiles = z.infer<typeof RunnerNetworkProfiles>;

/** Request: same shape; checks every line, then drops blank lines and duplicates. */
export const PutRunnerNetworkAccessRequest = RunnerNetworkAccess.transform((value, ctx) => {
  const refuse = (message: string, ...at: number[]) => {
    ctx.addIssue({ code: 'custom', path: ['allowedRules', ...at], message });
    return z.NEVER;
  };
  const rules = new Set<string>();
  for (const [index, raw] of value.allowedRules.entries()) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.length > NETWORK_RULE_MAX_CHARS) {
      return refuse(`Line ${index + 1} is longer than 1,000 characters.`, index);
    }
    const parsed = parseNetworkRule(line);
    if (!parsed.ok) {
      return refuse(`Line ${index + 1}: "${line}" is not a valid rule. ${PROBLEM_TEXT[parsed.problem]}`, index);
    }
    rules.add(parsed.text);
  }
  if (rules.size > NETWORK_RULES_MAX) return refuse(`Use ${NETWORK_RULES_MAX} rules or fewer.`);
  return { ...value, allowedRules: [...rules] };
});
export type PutRunnerNetworkAccessRequest = z.infer<typeof PutRunnerNetworkAccessRequest>;

const BlockedKind = z.enum(['site', 'path']);
export const BlockedSiteProfile = z.object({ profile: NetworkProfile, kind: BlockedKind });
export type BlockedSiteProfile = z.infer<typeof BlockedSiteProfile>;
export const BlockedSite = z.object({
  host: z.string().min(1).max(HOST_MAX_CHARS),
  /** The widest of the profiles' kinds. */
  kind: BlockedKind,
  /** The phases that blocked the site; empty for sites stored before profiles. */
  profiles: z.array(BlockedSiteProfile),
});
export type BlockedSite = z.infer<typeof BlockedSite>;
export const BlockedSitePage = pageOf(BlockedSite);
export type BlockedSitePage = z.infer<typeof BlockedSitePage>;

const StoredProfileKinds = z.record(z.string(), z.unknown());

/** The known profiles of a stored `profile_kinds`, in enum order. Unknown keys and values are skipped, never an error. */
export function blockedSiteProfiles(stored: unknown): BlockedSiteProfile[] {
  const kinds = StoredProfileKinds.safeParse(stored);
  if (!kinds.success) return [];
  return NetworkProfile.options.flatMap((profile) => {
    const entry = BlockedSiteProfile.safeParse({ profile, kind: kinds.data[profile] });
    return entry.success ? [entry.data] : [];
  });
}

/** Issue #697, "Default allowed domains": a snapshot of Claude's list, taken 2026-12-26. */
export const PACKAGE_MANAGER_GROUPS: readonly { name: string; sites: readonly string[] }[] = [
  {
    name: 'Anthropic',
    sites: [
      'api.anthropic.com',
      'docs.claude.com',
      'platform.claude.com',
      'code.claude.com',
      'claude.ai',
      'claude.com',
      'support.claude.com',
      'anthropic.com',
      'www.anthropic.com',
    ],
  },
  {
    name: 'Version control',
    sites: [
      'github.com',
      'www.github.com',
      'api.github.com',
      'npm.pkg.github.com',
      'raw.githubusercontent.com',
      'pkg-npm.githubusercontent.com',
      'objects.githubusercontent.com',
      'release-assets.githubusercontent.com',
      'codeload.github.com',
      'avatars.githubusercontent.com',
      'camo.githubusercontent.com',
      'gist.github.com',
      'gitlab.com',
      'www.gitlab.com',
      'registry.gitlab.com',
      'bitbucket.org',
      'www.bitbucket.org',
      'api.bitbucket.org',
    ],
  },
  {
    name: 'Containers',
    sites: [
      'registry-1.docker.io',
      'auth.docker.io',
      'index.docker.io',
      'hub.docker.com',
      'www.docker.com',
      'production.cloudflare.docker.com',
      'production.cloudfront.docker.com',
      'download.docker.com',
      'gcr.io',
      '*.gcr.io',
      'ghcr.io',
      'mcr.microsoft.com',
      '*.data.mcr.microsoft.com',
      'public.ecr.aws',
    ],
  },
  {
    name: 'Cloud platforms',
    sites: [
      'cloud.google.com',
      'accounts.google.com',
      'gcloud.google.com',
      '*.googleapis.com',
      'storage.googleapis.com',
      'compute.googleapis.com',
      'container.googleapis.com',
      'azure.com',
      'portal.azure.com',
      'microsoft.com',
      'www.microsoft.com',
      '*.microsoftonline.com',
      'packages.microsoft.com',
      'dotnet.microsoft.com',
      'dot.net',
      'visualstudio.com',
      'dev.azure.com',
      '*.amazonaws.com',
      '*.api.aws',
      'oracle.com',
      'www.oracle.com',
      'java.com',
      'www.java.com',
      'java.net',
      'www.java.net',
      'download.oracle.com',
      'yum.oracle.com',
      '*.r2.cloudflarestorage.com',
    ],
  },
  {
    name: 'JavaScript',
    sites: [
      'registry.npmjs.org',
      'www.npmjs.com',
      'www.npmjs.org',
      'npmjs.com',
      'npmjs.org',
      'yarnpkg.com',
      'registry.yarnpkg.com',
      'jsr.io',
      'npm.jsr.io',
    ],
  },
  {
    name: 'Python',
    sites: [
      'pypi.org',
      'www.pypi.org',
      'files.pythonhosted.org',
      'pythonhosted.org',
      'test.pypi.org',
      'pypi.python.org',
      'pypa.io',
      'www.pypa.io',
    ],
  },
  {
    name: 'Ruby',
    sites: [
      'rubygems.org',
      'www.rubygems.org',
      'api.rubygems.org',
      'index.rubygems.org',
      'ruby-lang.org',
      'www.ruby-lang.org',
      'rubyforge.org',
      'www.rubyforge.org',
      'rubyonrails.org',
      'www.rubyonrails.org',
      'rvm.io',
      'get.rvm.io',
    ],
  },
  {
    name: 'Rust',
    sites: [
      'crates.io',
      'www.crates.io',
      'index.crates.io',
      'static.crates.io',
      'rustup.rs',
      'static.rust-lang.org',
      'www.rust-lang.org',
    ],
  },
  {
    name: 'Go',
    sites: [
      'proxy.golang.org',
      'sum.golang.org',
      'index.golang.org',
      'golang.org',
      'www.golang.org',
      'goproxy.io',
      'pkg.go.dev',
    ],
  },
  {
    name: 'JVM',
    sites: [
      'maven.org',
      'repo.maven.org',
      'central.maven.org',
      'repo1.maven.org',
      'repo.maven.apache.org',
      'maven.google.com',
      'jcenter.bintray.com',
      'gradle.org',
      'www.gradle.org',
      'services.gradle.org',
      'plugins.gradle.org',
      'plugins-artifacts.gradle.org',
      'kotlinlang.org',
      'www.kotlinlang.org',
      'spring.io',
      'repo.spring.io',
    ],
  },
  {
    name: 'Other package managers',
    sites: [
      'packagist.org',
      'www.packagist.org',
      'repo.packagist.org',
      'nuget.org',
      'www.nuget.org',
      'api.nuget.org',
      'pub.dev',
      'api.pub.dev',
      'hex.pm',
      'www.hex.pm',
      'cpan.org',
      'www.cpan.org',
      'metacpan.org',
      'www.metacpan.org',
      'api.metacpan.org',
      'cocoapods.org',
      'www.cocoapods.org',
      'cdn.cocoapods.org',
      'haskell.org',
      'www.haskell.org',
      'hackage.haskell.org',
      'swift.org',
      'www.swift.org',
    ],
  },
  {
    name: 'Linux',
    sites: [
      'archive.ubuntu.com',
      'security.ubuntu.com',
      'ubuntu.com',
      'www.ubuntu.com',
      '*.ubuntu.com',
      'ppa.launchpad.net',
      'launchpad.net',
      'www.launchpad.net',
      '*.nixos.org',
    ],
  },
  {
    name: 'Developer tools',
    sites: [
      'dl.k8s.io',
      'pkgs.k8s.io',
      'k8s.io',
      'www.k8s.io',
      'releases.hashicorp.com',
      'apt.releases.hashicorp.com',
      'rpm.releases.hashicorp.com',
      'archive.releases.hashicorp.com',
      'hashicorp.com',
      'www.hashicorp.com',
      'repo.anaconda.com',
      'conda.anaconda.org',
      'anaconda.org',
      'www.anaconda.com',
      'anaconda.com',
      'continuum.io',
      'apache.org',
      'www.apache.org',
      'archive.apache.org',
      'downloads.apache.org',
      'eclipse.org',
      'www.eclipse.org',
      'download.eclipse.org',
      'nodejs.org',
      'www.nodejs.org',
      'developer.apple.com',
      'developer.android.com',
      'pkg.stainless.com',
      'binaries.prisma.sh',
    ],
  },
  {
    name: 'Monitoring',
    sites: ['http-intake.logs.datadoghq.com', '*.datadoghq.com', '*.datadoghq.eu', 'api.honeycomb.io'],
  },
  {
    name: 'Mirrors and CDNs',
    sites: [
      'sourceforge.net',
      '*.sourceforge.net',
      'packagecloud.io',
      '*.packagecloud.io',
      'fonts.googleapis.com',
      'fonts.gstatic.com',
    ],
  },
  {
    name: 'Schemas',
    sites: ['json-schema.org', 'www.json-schema.org', 'json.schemastore.org', 'www.schemastore.org'],
  },
  {
    name: 'Model Context Protocol',
    sites: ['*.modelcontextprotocol.io'],
  },
];

/** All groups, flat, in order. */
export const PACKAGE_MANAGER_SITES: readonly string[] = PACKAGE_MANAGER_GROUPS.flatMap((group) => group.sites);
