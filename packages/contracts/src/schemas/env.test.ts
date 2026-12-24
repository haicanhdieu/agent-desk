import { describe, expect, it } from 'vitest';
import {
  CreateEnvSecretRequest,
  CreateEnvVarRequest,
  ENV_CAP_DETAIL_PREFIX,
  ENV_MAX_TOTAL_BYTES,
  ENV_SIZE_DETAIL_PREFIX,
  ENV_NAME_MAX,
  ENV_VALUE_MAX_BYTES,
  EnvEntryDto,
  EnvListQuery,
  EnvName,
  EnvSecretValue,
  GatewayHost,
  GatewaySpec,
  NEW_DESTINATION_VALUE_HELP,
  SecretMode,
  secretChangeNeedsValue,
  EnvVarValue,
  RESERVED_ENV_NAMES,
  RESERVED_ENV_PREFIXES,
  SECRET_VALUE_MIN_LENGTH,
  UpdateEnvSecretRequest,
  UpdateEnvVarRequest,
  isReservedEnvName,
} from '../index';

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => schema.safeParse(v).success;
const bytes = (n: number) => 'a'.repeat(n);

describe('env limits', () => {
  it('pins the constants', () => {
    expect(ENV_NAME_MAX).toBe(128);
    expect(ENV_VALUE_MAX_BYTES).toBe(8192);
    expect(ENV_MAX_TOTAL_BYTES).toBe(262144);
    expect(SECRET_VALUE_MIN_LENGTH).toBe(6);
  });

  it('pins the start of the two 409 details the web tells apart', () => {
    expect(ENV_CAP_DETAIL_PREFIX).toBe('This project already has the maximum of ');
    expect(ENV_SIZE_DETAIL_PREFIX).toBe('Names and values together cannot exceed ');
  });
});

describe('EnvName', () => {
  it.each([
    ['A'.repeat(128), true],
    ['A'.repeat(129), false],
    ['1A', false],
    ['', false],
    ['A B', false],
    ['MY-VAR', false],
    [' DB', false],
    ['NAMÉ', false],
    ['_A1', true],
    ['db_host', true],
    ['DB_HOST', true],
    ['path', true],
  ])('%j -> %s', (name, expected) => {
    expect(ok(EnvName, name)).toBe(expected);
  });

  it.each([...RESERVED_ENV_NAMES])('refuses reserved name %s', (name) => {
    expect(ok(EnvName, name)).toBe(false);
    expect(isReservedEnvName(name)).toBe(true);
  });

  it.each([...RESERVED_ENV_PREFIXES])('refuses prefix %s', (prefix) => {
    expect(ok(EnvName, `${prefix}X`)).toBe(false);
    expect(isReservedEnvName(`${prefix}X`)).toBe(true);
  });

  it.each(['PATHS', 'MY_RUN_ID', 'MY_PATH', 'GITHUB_TOKEN2', 'BASH', 'LDX', 'RUNNER', 'AGENTS'])(
    'accepts near-miss %s',
    (name) => {
      expect(ok(EnvName, name)).toBe(true);
      expect(isReservedEnvName(name)).toBe(false);
    },
  );

  it('refuses AGENTDESK_X and lowercase is not reserved (case-sensitive)', () => {
    expect(ok(EnvName, 'AGENTDESK_X')).toBe(false);
    expect(ok(EnvName, 'path')).toBe(true);
  });

  it('says why GITHUB_TOKEN is refused', () => {
    const r = EnvName.safeParse('GITHUB_TOKEN');
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe('GITHUB_TOKEN is reserved: Agent Desk sets it for every run.');
  });
});

describe('isReservedEnvName with a passed prefix list', () => {
  it('refuses a name that starts with a prefix in the list', () => {
    expect(isReservedEnvName('VENDOR_KEY', ['VENDOR_'])).toBe(true);
  });

  it('accepts a prefix not in the list, with no claude literal needed', () => {
    expect(isReservedEnvName('CLAUDE_KEY', ['VENDOR_'])).toBe(false);
  });

  it('still refuses the reserved names whatever the list', () => {
    expect(isReservedEnvName('GITHUB_TOKEN', [])).toBe(true);
  });
});

describe('EnvName messages', () => {
  const msgs = (v: string) => EnvName.safeParse(v).error?.issues.map((i) => i.message);

  it('asks for a name when empty', () => {
    expect(msgs('')?.[0]).toBe('Enter a name.');
  });

  it('explains the allowed characters', () => {
    expect(msgs('1A')).toEqual(['Use letters, digits and _, and do not start with a digit.']);
    expect(msgs('A-B')).toEqual(['Use letters, digits and _, and do not start with a digit.']);
  });

  it('explains the length limit', () => {
    expect(msgs('A'.repeat(129))).toEqual(['Use 128 characters or fewer.']);
  });
});

describe('EnvVarValue', () => {
  it.each([
    ['empty', '', true],
    ['8192 bytes', bytes(8192), true],
    ['8193 bytes', bytes(8193), false],
    ['multibyte 4096 chars = 8192 bytes', 'é'.repeat(4096), true],
    ['multibyte 4097 chars = 8194 bytes', 'é'.repeat(4097), false],
    ['LF', 'a\nb', false],
    ['CR', 'a\rb', false],
    ['CRLF', 'a\r\nb', false],
    ['NUL', 'a\u0000b', false],
  ])('%s', (_label, value, expected) => {
    expect(ok(EnvVarValue, value)).toBe(expected);
  });

  it('explains a line break', () => {
    expect(EnvVarValue.safeParse('a\nb').error?.issues[0]?.message).toBe('A value cannot contain a line break.');
  });

  it('explains a value over 8 KiB', () => {
    expect(EnvVarValue.safeParse(bytes(8193)).error?.issues[0]?.message).toBe('Use 8 KiB or less.');
  });
});

describe('EnvSecretValue', () => {
  it.each([
    ['empty', '', false],
    ['5 chars', '12345', false],
    ['6 chars', '123456', true],
    ['8192 bytes', bytes(8192), true],
    ['8193 bytes', bytes(8193), false],
    ['line break', 'abcdef\nx', false],
  ])('%s', (_label, value, expected) => {
    expect(ok(EnvSecretValue, value)).toBe(expected);
  });

  it('asks for a value when the secret is empty', () => {
    expect(EnvSecretValue.safeParse('').error?.issues.map((i) => i.message)).toEqual(['Enter a value.']);
  });

  it.each(['1', '12345'])('explains a short value %j', (value) => {
    expect(EnvSecretValue.safeParse(value).error?.issues.map((i) => i.message)).toEqual(['Too short to hide in logs.']);
  });
});

describe('EnvListQuery', () => {
  it.each([
    [{}, false],
    [{ kind: 'other' }, false],
    [{ kind: 'plain' }, true],
    [{ kind: 'secret', pageSize: '100' }, true],
    [{ kind: 'secret', pageSize: '101' }, false],
  ])('%j -> %s', (q, expected) => {
    expect(ok(EnvListQuery, q)).toBe(expected);
  });
});

describe('request bodies', () => {
  it('create var and secret take name and value', () => {
    expect(ok(CreateEnvVarRequest, { name: 'DB_HOST', value: '' })).toBe(true);
    expect(ok(CreateEnvVarRequest, { name: 'PATH', value: 'x' })).toBe(false);
    expect(ok(CreateEnvVarRequest, { name: 'DB_HOST' })).toBe(false);
    expect(ok(CreateEnvSecretRequest, { name: 'DB_PASS', value: '123456', mode: 'exposed' })).toBe(true);
    expect(ok(CreateEnvSecretRequest, { name: 'DB_PASS', value: '12345', mode: 'exposed' })).toBe(false);
    expect(ok(CreateEnvSecretRequest, { name: 'DB_PASS', value: '123456' })).toBe(false);
  });

  it('update takes only value', () => {
    expect(ok(UpdateEnvVarRequest, { value: '' })).toBe(true);
    expect(ok(UpdateEnvVarRequest, {})).toBe(false);
    expect(ok(UpdateEnvSecretRequest, { value: '123456' })).toBe(true);
    expect(ok(UpdateEnvSecretRequest, { value: '1' })).toBe(false);
  });
});

describe('EnvEntryDto', () => {
  const base = {
    name: 'A',
    kind: 'secret',
    updatedAt: '2026-11-23T00:00:00.000Z',
    updatedBy: 'ann',
    mode: 'exposed',
    gateway: null,
  };
  it('accepts a null value and a string value', () => {
    expect(ok(EnvEntryDto, { ...base, value: null })).toBe(true);
    expect(ok(EnvEntryDto, { ...base, kind: 'plain', value: 'x' })).toBe(true);
  });
  it('refuses an unknown kind', () => {
    expect(ok(EnvEntryDto, { ...base, kind: 'other', value: null })).toBe(false);
  });
});

const firstIssue = (
  schema: {
    safeParse: (v: unknown) => { success: boolean; error?: { issues: { message: string; path: PropertyKey[] }[] } };
  },
  v: unknown,
) => {
  const r = schema.safeParse(v);
  return r.success ? null : (r.error?.issues[0] ?? null);
};

describe('SecretMode', () => {
  it('has gateway, setup_only and exposed only', () => {
    expect(SecretMode.options).toEqual(['gateway', 'setup_only', 'exposed']);
  });
});

describe('GatewayHost', () => {
  it.each([
    ['api.example.com', 'api.example.com'],
    ['API.Example.COM', 'api.example.com'],
    ['api.example.com:8443', 'api.example.com:8443'],
    ['localhost', 'localhost'],
  ])('accepts and normalises %s', (input, want) => {
    expect(GatewayHost.parse(input)).toBe(want);
  });
  it.each([
    ['https://api.example.com', 'Enter the host name without http:// or https://.'],
    ['http://api.example.com', 'Enter the host name without http:// or https://.'],
    ['api.example.com/v1', 'Enter the host name without a path.'],
    ['*.example.com', 'Enter each host name in full, without *.'],
    ['', 'Enter a host name like api.example.com, with an optional :port.'],
    ['api example.com', 'Enter a host name like api.example.com, with an optional :port.'],
    ['api.example.com:', 'Enter a host name like api.example.com, with an optional :port.'],
    ['api.example.com:99999', 'Enter a host name like api.example.com, with an optional :port.'],
    ['-bad.example.com', 'Enter a host name like api.example.com, with an optional :port.'],
  ])('refuses %j with its message', (input, message) => {
    expect(firstIssue(GatewayHost, input)?.message).toBe(message);
  });
});

describe('GatewaySpec', () => {
  const attach = { kind: 'header', name: 'Authorization', scheme: 'Bearer' } as const;
  const spec = (over: Record<string, unknown> = {}) => ({ hosts: ['api.example.com'], attach, ...over });

  it('accepts 1 and 10 hosts, refuses none and 11 with their messages on hosts', () => {
    expect(ok(GatewaySpec, spec())).toBe(true);
    const ten = Array.from({ length: 10 }, (_, i) => `h${i}.example.com`);
    expect(ok(GatewaySpec, spec({ hosts: ten }))).toBe(true);
    expect(firstIssue(GatewaySpec, spec({ hosts: [] }))).toMatchObject({
      message: 'Add at least one host.',
      path: ['hosts'],
    });
    expect(firstIssue(GatewaySpec, spec({ hosts: [...ten, 'h10.example.com'] }))).toMatchObject({
      message: 'Use 10 hosts or fewer.',
      path: ['hosts'],
    });
  });
  it('puts a host error on the host index', () => {
    expect(firstIssue(GatewaySpec, spec({ hosts: ['a.example.com', 'https://b.example.com'] }))).toMatchObject({
      message: 'Enter the host name without http:// or https://.',
      path: ['hosts', 1],
    });
  });
  it('refuses a duplicate after normalising, on the later host', () => {
    expect(firstIssue(GatewaySpec, spec({ hosts: ['api.example.com', 'API.example.com'] }))).toMatchObject({
      message: 'This host is already listed.',
      path: ['hosts', 1],
    });
  });
  it('accepts the three attach kinds and refuses a missing name', () => {
    expect(ok(GatewaySpec, spec({ attach: { kind: 'basic' } }))).toBe(true);
    expect(ok(GatewaySpec, spec({ attach: { kind: 'basic', username: 'bot' } }))).toBe(true);
    expect(ok(GatewaySpec, spec({ attach: { kind: 'query', name: 'key' } }))).toBe(true);
    expect(firstIssue(GatewaySpec, spec({ attach: { kind: 'header', name: '' } }))).toMatchObject({
      message: 'Enter a header name.',
      path: ['attach', 'name'],
    });
    expect(firstIssue(GatewaySpec, spec({ attach: { kind: 'query', name: '' } }))).toMatchObject({
      message: 'Enter a parameter name.',
      path: ['attach', 'name'],
    });
    expect(ok(GatewaySpec, spec({ attach: { kind: 'cookie', name: 'x' } }))).toBe(false);
  });
  it('takes optional methods from a closed list and refuses unknown keys', () => {
    expect(ok(GatewaySpec, spec({ methods: ['GET', 'POST'] }))).toBe(true);
    expect(ok(GatewaySpec, spec({ methods: ['TRACE'] }))).toBe(false);
    expect(ok(GatewaySpec, spec({ extra: 1 }))).toBe(false);
  });
});

describe('secret requests with a mode', () => {
  const gateway = { hosts: ['api.example.com'], attach: { kind: 'basic' } };
  it('create without a mode fails at /mode', () => {
    expect(ok(CreateEnvSecretRequest, { name: 'TOKEN', value: '123456' })).toBe(false);
    expect(firstIssue(CreateEnvSecretRequest, { name: 'TOKEN', value: '123456' })?.path).toEqual(['mode']);
  });
  it('create takes each mode, and gateway needs its spec', () => {
    expect(ok(CreateEnvSecretRequest, { name: 'T', value: '123456', mode: 'exposed' })).toBe(true);
    expect(ok(CreateEnvSecretRequest, { name: 'T', value: '123456', mode: 'setup_only' })).toBe(true);
    expect(ok(CreateEnvSecretRequest, { name: 'T', value: '123456', mode: 'gateway', gateway })).toBe(true);
    expect(firstIssue(CreateEnvSecretRequest, { name: 'T', value: '123456', mode: 'gateway' })?.path).toEqual([
      'gateway',
    ]);
    expect(ok(CreateEnvSecretRequest, { name: 'T', value: '123456', mode: 'exposed', gateway })).toBe(false);
    expect(ok(CreateEnvSecretRequest, { name: 'T', value: '123456', mode: 'nope' })).toBe(false);
  });
  it('update takes no value, to change only the mode or the hosts', () => {
    expect(ok(UpdateEnvSecretRequest, { mode: 'setup_only' })).toBe(true);
    expect(ok(UpdateEnvSecretRequest, { mode: 'gateway', gateway })).toBe(true);
    expect(ok(UpdateEnvSecretRequest, { mode: 'gateway' })).toBe(false);
    expect(ok(UpdateEnvSecretRequest, { value: '1' })).toBe(false);
  });
  it('update refuses a body that changes nothing', () => {
    expect(ok(UpdateEnvSecretRequest, {})).toBe(false);
    expect(ok(UpdateEnvSecretRequest, { value: '123456' })).toBe(true);
  });
  it('update takes mode and gateway the same way', () => {
    expect(ok(UpdateEnvSecretRequest, { value: '123456', mode: 'gateway', gateway })).toBe(true);
    expect(ok(UpdateEnvSecretRequest, { value: '123456', mode: 'gateway' })).toBe(false);
    expect(ok(UpdateEnvSecretRequest, { value: '123456', mode: 'setup_only', gateway })).toBe(false);
  });
  it('EnvEntryDto carries mode and gateway, null for a plain entry', () => {
    const base = { name: 'A', kind: 'secret', updatedAt: '2026-11-23T00:00:00.000Z', updatedBy: 'ann', value: null };
    expect(ok(EnvEntryDto, { ...base, mode: 'gateway', gateway })).toBe(true);
    expect(ok(EnvEntryDto, { ...base, kind: 'plain', value: 'x', mode: null, gateway: null })).toBe(true);
    expect(ok(EnvEntryDto, base)).toBe(false);
  });
});

describe('secretChangeNeedsValue', () => {
  const g = (over: Record<string, unknown> = {}) =>
    GatewaySpec.parse({ hosts: ['a.example.com'], attach: { kind: 'header', name: 'X-Key' }, ...over });
  const state = (mode: SecretMode, gateway: ReturnType<typeof g> | null = null) => ({ mode, gateway });
  const gw = state('gateway', g());

  it.each([
    ['exposed', 'exposed', false],
    ['exposed', 'setup_only', false],
    ['exposed', 'gateway', true],
    ['setup_only', 'exposed', true],
    ['setup_only', 'setup_only', false],
    ['setup_only', 'gateway', true],
    ['gateway', 'exposed', true],
    ['gateway', 'setup_only', true],
  ] as const)('%s to %s needs a value: %s', (a, b, want) => {
    const side = (m: SecretMode) => (m === 'gateway' ? gw : state(m));
    expect(secretChangeNeedsValue(side(a), side(b))).toBe(want);
  });

  const change = (after: ReturnType<typeof g>, before = g()) =>
    secretChangeNeedsValue(state('gateway', before), state('gateway', after));
  it('gateway to the same gateway needs none', () => {
    expect(change(g())).toBe(false);
  });
  it('removing a host or reordering or re-casing needs none, adding one needs a value', () => {
    const two = g({ hosts: ['a.example.com', 'b.example.com'] });
    expect(change(g(), two)).toBe(false);
    expect(change(g({ hosts: ['b.example.com', 'A.example.com'] }), two)).toBe(false);
    expect(change(two, g())).toBe(true);
    expect(change(g({ hosts: ['c.example.com'] }), two)).toBe(true);
  });
  it('methods: removing needs none; adding, or clearing to allow all, needs a value', () => {
    expect(change(g({ methods: ['GET'] }), g({ methods: ['GET', 'POST'] }))).toBe(false);
    expect(change(g({ methods: ['GET'] }), g())).toBe(false);
    expect(change(g({ methods: ['GET', 'POST'] }), g({ methods: ['GET'] }))).toBe(true);
    expect(change(g(), g({ methods: ['GET'] }))).toBe(true);
    expect(change(g({ methods: ['POST'] }), g({ methods: ['GET'] }))).toBe(true);
  });
  it('changing the attach shape or its slot needs a value', () => {
    expect(change(g({ attach: { kind: 'header', name: 'X-Other' } }))).toBe(true);
    expect(change(g({ attach: { kind: 'header', name: 'X-Key', scheme: 'Bearer' } }))).toBe(true);
    expect(change(g({ attach: { kind: 'query', name: 'X-Key' } }))).toBe(true);
    expect(change(g({ attach: { kind: 'basic' } }))).toBe(true);
    expect(
      change(g({ attach: { kind: 'basic', username: 'b' } }), g({ attach: { kind: 'basic', username: 'a' } })),
    ).toBe(true);
    expect(change(g({ attach: { kind: 'query', name: 'k2' } }), g({ attach: { kind: 'query', name: 'k1' } }))).toBe(
      true,
    );
  });
  it('exports the help text', () => {
    expect(NEW_DESTINATION_VALUE_HELP).toBe('Enter the value again: it will go somewhere new.');
  });
});

describe('Gateway settings are refused at save when a run could not use them', () => {
  const gw = (attach: Record<string, unknown>, host = 'api.example.com') => ({ hosts: [host], attach });
  const create = (name: string, gateway: unknown) =>
    CreateEnvSecretRequest.safeParse({ name, value: 'secret-value-1', mode: 'gateway', gateway });
  const paths = (name: string, gateway: unknown) => create(name, gateway).error?.issues.map((i) => i.path.join('.'));
  const header = { kind: 'header', name: 'Authorization' };
  const label = 'a'.repeat(63);

  it.each([
    ['a lowercase variable name', 'npm_token', gw(header), 'name'],
    ['a header name with a space', 'TOK', gw({ kind: 'header', name: 'X Token' }), 'gateway.attach.name'],
    ['a header name with a colon', 'TOK', gw({ kind: 'header', name: 'X-Token:' }), 'gateway.attach.name'],
    ['a prefix over 31 characters', 'TOK', gw({ ...header, scheme: 'x'.repeat(32) }), 'gateway.attach.scheme'],
    ['a prefix that is not plain ASCII', 'TOK', gw({ ...header, scheme: 'Béarer' }), 'gateway.attach.scheme'],
    ['a Basic user with a colon', 'TOK', gw({ kind: 'basic', username: 'a:b' }), 'gateway.attach.username'],
    ['a query name with a space', 'TOK', gw({ kind: 'query', name: 'api key' }), 'gateway.attach.name'],
    ['a host over 253 characters', 'TOK', gw(header, `${label}.${label}.${label}.${label}`), 'gateway.hosts.0'],
  ])('refuses %s at its field', (_what, name, gateway, path) => {
    expect(paths(name, gateway)).toEqual([path]);
  });

  it('accepts the widest values the pod access rules take', () => {
    expect(create('TOK_1', gw({ ...header, scheme: 'x'.repeat(31) })).success).toBe(true);
    expect(create('TOK', gw({ kind: 'query', name: 'api_key.v-2' })).success).toBe(true);
  });

  it('keeps lowercase names for the other modes', () => {
    expect(
      CreateEnvSecretRequest.safeParse({ name: 'npm_token', value: 'secret-value-1', mode: 'exposed' }).success,
    ).toBe(true);
  });
});
