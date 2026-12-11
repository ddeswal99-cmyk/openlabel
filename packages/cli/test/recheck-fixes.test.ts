/** Regression tests for the full-codebase recheck fixes (CLI side). Runs the real CLI via tsx. */
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { sampleLabel } from '@openlabel/core';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const cliSrc = join(here, '../src/index.ts');
const tsx = join(here, '../../../node_modules/.bin/tsx');
const FIXTURES = join(here, '../../../fixtures/plugins');

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ol-clifix-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

interface RunResult { code: number; out: string; err: string }
async function run(args: string[], cwd: string): Promise<RunResult> {
  try {
    const r = await exec(tsx, [cliSrc, ...args], { cwd, timeout: 120_000 });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string };
    return { code: x.code ?? 1, out: x.stdout ?? '', err: x.stderr ?? '' };
  }
}

describe('serve validation happens before side effects', () => {
  it('rejects a bad port / empty host without creating a data dir', async () => {
    const dir = tmp();
    const dataDir = join(dir, 'data');
    expect((await run(['serve', '--port', 'abc', '--data-dir', dataDir], dir)).code).toBe(1);
    expect(existsSync(dataDir)).toBe(false);
    expect((await run(['serve', '--port', '3100', '--host', '', '--data-dir', dataDir], dir)).code).toBe(1);
    expect(existsSync(dataDir)).toBe(false);
    expect((await run(['serve', '--port=', '--data-dir', dataDir], dir)).code).toBe(1);
    expect(existsSync(dataDir)).toBe(false);
    // Three CLI process spawns via tsx; under full-suite parallel load this
    // legitimately exceeds the default 5 s test timeout.
  }, 60_000);
});

describe('plugin policy atomicity', () => {
  it('a failing --trust leaves the policy unchanged', async () => {
    const dir = tmp();
    const dataDir = join(dir, 'data');
    const r = await run(['plugin', 'policy', '--data-dir', dataDir, '--require-signed', 'on', '--trust', join(dir, 'nope.pub'), '--name', 'Bad'], dir);
    expect(r.code).toBe(1);
    const policyFile = join(dataDir, 'plugins', 'policy.json');
    if (existsSync(policyFile)) expect(JSON.parse(readFileSync(policyFile, 'utf8')).requireSigned).toBeFalsy();
  });
});

describe('user commands', () => {
  it('user list on a fresh dir seeds nothing and prints no password', async () => {
    const dir = tmp();
    const dataDir = join(dir, 'data');
    const r = await run(['user', 'list', '--data-dir', dataDir], dir);
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain('emporary password');
    expect(existsSync(join(dataDir, 'users.json'))).toBe(false);
  });
  it('user create with a bad role does not print a generated password', async () => {
    const dir = tmp();
    const r = await run(['user', 'create', 'sam1', '--data-dir', join(dir, 'data'), '--role', 'superuser', '--generate'], dir);
    expect(r.code).toBe(1);
    expect(r.out + r.err).not.toContain('Generated password:');
  });
  it('--generate with --password is refused', async () => {
    const dir = tmp();
    const r = await run(['user', 'create', 'sam1', '--data-dir', join(dir, 'data'), '--generate', '--password', 'password-1234'], dir);
    expect(r.code).toBe(1);
  });
});

describe('small CLI guards', () => {
  it('`new` refuses to clobber the default label.json', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'label.json'), 'SENTINEL');
    expect((await run(['new'], dir)).code).toBe(1);
    expect(readFileSync(join(dir, 'label.json'), 'utf8')).toBe('SENTINEL');
  });
  it('templates --id without --out is an error, not a silent listing', async () => {
    const dir = tmp();
    expect((await run(['templates', '-i', 'bogus-id'], dir)).code).toBe(1);
  });
  it('print --failover with an empty host is refused at parse time', async () => {
    const dir = tmp();
    const docFile = join(dir, 'label.json');
    writeFileSync(docFile, JSON.stringify(sampleLabel()));
    const r = await run(['print', docFile, '--transport', 'tcp', '--host', '127.0.0.1', '--failover', ':9101'], dir);
    expect(r.code).toBe(1);
    expect(r.err + r.out).toMatch(/host is required/);
  });
  it('keygen refuses to overwrite an existing .pub', async () => {
    const dir = tmp();
    expect((await run(['plugin', 'keygen', '--out', join(dir, 'k1')], dir)).code).toBe(0);
    rmSync(join(dir, 'k1.key'));
    writeFileSync(join(dir, 'k1.pub'), 'SENTINEL');
    expect((await run(['plugin', 'keygen', '--out', join(dir, 'k1')], dir)).code).toBe(1);
    expect(readFileSync(join(dir, 'k1.pub'), 'utf8')).toBe('SENTINEL');
  });
  it('installing a bare plugin.json bundles its folder', async () => {
    const dir = tmp();
    const src = join(FIXTURES, 'openlabel.qz-tray');
    const copy = join(dir, 'qz');
    cpSync(src, copy, { recursive: true });
    mkdirSync(join(dir, 'data'), { recursive: true });
    const r = await run(['plugin', 'install', join(copy, 'plugin.json'), '--data-dir', join(dir, 'data')], dir);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Installed/);
  });
});
