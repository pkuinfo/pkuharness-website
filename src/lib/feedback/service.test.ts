import { describe, expect, test } from 'bun:test';
import { createPrivateKey, sign, X509Certificate } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyAttestation } from './attestation';
import fixture from './fixtures/attestation.json';
import { createFeedbackService, type FeedbackConfig, SIGN_PREFIX } from './service';

type Leaf = typeof fixture.tee;
let clock = fixture.now + 1000;

function make(over: Partial<FeedbackConfig> = {}, dir = mkdtempSync(join(tmpdir(), 'fb-'))) {
  return {
    dir,
    svc: createFeedbackService({
      dir,
      secret: Buffer.from(fixture.secret),
      packageName: fixture.packageName,
      certDigests: [fixture.digest],
      roots: [fixture.root],
      allowSoftware: false,
      revoked: async () => new Set(),
      now: () => clock,
      ...over,
    }),
  };
}

const payload = (message = '课表页面在深色模式下看不清楚', extra: object = {}) =>
  JSON.stringify({ category: 'bug', message, app: { version: '1.0.37' }, ...extra });

function signed(leaf: Leaf, challenge: string, body: string) {
  const key = createPrivateKey(leaf.privateKey);
  return sign('sha256', Buffer.from(`${SIGN_PREFIX}\n${challenge}\n${body}`), key).toString('base64');
}

async function registered(svc: ReturnType<typeof make>['svc'], leaf: Leaf = fixture.tee) {
  return (await svc.register({ challenge: leaf.challenge, chain: leaf.chain }, '1.1.1.1')).deviceId;
}

function send(
  svc: ReturnType<typeof make>['svc'],
  deviceId: string,
  body = payload(),
  ip = '1.1.1.1',
  leaf: Leaf = fixture.tee,
) {
  const { challenge } = svc.issue('submit', ip);
  return svc.submit({ deviceId, challenge, payload: body, sig: signed(leaf, challenge, body) }, ip);
}

describe('attestation', () => {
  const opts = { packageName: fixture.packageName, certDigests: [fixture.digest], roots: [fixture.root] };
  const challenge = (l: Leaf) => Buffer.from(l.challenge);

  test('a hardware chain from the trusted root naming our app passes', () => {
    const a = verifyAttestation(fixture.tee.chain, { ...opts, challenge: challenge(fixture.tee) });
    expect(a.securityLevel).toBe('tee');
    expect(a.packages).toEqual([fixture.packageName]);
    expect(
      verifyAttestation(fixture.strongbox.chain, { ...opts, challenge: challenge(fixture.strongbox) }).securityLevel,
    ).toBe('strongbox');
  });

  test('refuses another app, another signing key, unlocked boot, software keys and other roots', () => {
    const fail =
      (l: Leaf, o = {}) =>
      () =>
        verifyAttestation(l.chain, { ...opts, challenge: challenge(l), ...o });
    expect(fail(fixture.wrongApp)).toThrow('wrong app');
    expect(fail(fixture.wrongKey)).toThrow('release key');
    expect(fail(fixture.unlockedBoot)).toThrow('unverified boot');
    expect(fail(fixture.software)).toThrow('not hardware-backed');
    expect(fail(fixture.tee, { roots: [] })).toThrow('untrusted root');
    expect(fail(fixture.tee, { challenge: Buffer.from('other') })).toThrow('challenge mismatch');
    expect(fail(fixture.software, { allowSoftware: true })).not.toThrow();
  });

  test('refuses a revoked certificate and a tampered chain', () => {
    const intermediate = fixture.tee.chain[1];
    const serial = new X509Certificate(Buffer.from(intermediate, 'base64')).serialNumber
      .toLowerCase()
      .replace(/^0+/, '');
    expect(() =>
      verifyAttestation(fixture.tee.chain, { ...opts, challenge: challenge(fixture.tee), revoked: new Set([serial]) }),
    ).toThrow('revoked');
    const swapped = [fixture.strongbox.chain[0], fixture.tee.chain[1], fixture.tee.chain[2]];
    expect(() => verifyAttestation(swapped, { ...opts, challenge: challenge(fixture.tee) })).toThrow(
      'challenge mismatch',
    );
    expect(() =>
      verifyAttestation([fixture.tee.chain[0], fixture.tee.chain[2]], { ...opts, challenge: challenge(fixture.tee) }),
    ).toThrow('not signed');
  });
});

describe('feedback protocol', () => {
  test('register once, then send signed feedback; it is stored and listed', async () => {
    clock = fixture.now + 1000;
    const { svc, dir } = make();
    const id = await registered(svc);
    expect(id).toHaveLength(43);
    const sent = send(svc, id);
    expect(sent.id).toBeTruthy();
    const list = svc.list();
    expect(list).toHaveLength(1);
    expect(list[0].payload.message).toBe('课表页面在深色模式下看不清楚');
    expect(list[0].ip).not.toContain('1.1.1.1');
    // A restart reloads devices and the day's history.
    const again = make({}, dir).svc;
    expect(() => send(again, id)).toThrow('already received');
    expect(send(again, id, payload('另一个问题')).id).toBeTruthy();
  });

  test('challenges are single use, purpose-bound and expire', async () => {
    clock = fixture.now + 1000;
    const { svc } = make();
    const id = await registered(svc);
    await expect(
      svc.register({ challenge: fixture.tee.challenge, chain: fixture.tee.chain }, '1.1.1.1'),
    ).rejects.toThrow('already used');
    const { challenge } = svc.issue('register', '2.2.2.2');
    const body = payload();
    expect(() =>
      svc.submit({ deviceId: id, challenge, payload: body, sig: signed(fixture.tee, challenge, body) }, '2.2.2.2'),
    ).toThrow('Unknown challenge');
    const late = svc.issue('submit', '2.2.2.2').challenge;
    clock += 6 * 60_000;
    expect(() =>
      svc.submit({ deviceId: id, challenge: late, payload: body, sig: signed(fixture.tee, late, body) }, '2.2.2.2'),
    ).toThrow('expired');
  });

  test('an expired register challenge is refused even with a valid chain', async () => {
    clock = fixture.now + 6 * 60_000;
    const { svc } = make();
    await expect(registered(svc)).rejects.toThrow('expired');
  });

  test('refuses unknown devices, wrong signatures, tampered payloads and bad fields', async () => {
    clock = fixture.now + 1000;
    const { svc } = make();
    const id = await registered(svc);
    expect(() => send(svc, 'x'.repeat(43))).toThrow('Register');
    expect(() => send(svc, id, payload(), '1.1.1.1', fixture.strongbox)).toThrow('Signature');
    const { challenge } = svc.issue('submit', '1.1.1.1');
    const body = payload('原来的话');
    const sig = signed(fixture.tee, challenge, body);
    expect(() => svc.submit({ deviceId: id, challenge, payload: payload('改过的话'), sig }, '1.1.1.1')).toThrow(
      'Signature',
    );
    expect(() => send(svc, id, payload('x'.repeat(5000)))).toThrow('expected fields');
    expect(() => send(svc, id, payload('ok 的反馈', { token: 'secret' }))).toThrow('expected fields');
  });

  test('a device is limited to 3 per 10 minutes', async () => {
    clock = fixture.now + 1000;
    const { svc } = make();
    const id = await registered(svc);
    for (let i = 0; i < 3; i++) send(svc, id, payload(`第 ${i} 条反馈`));
    expect(() => send(svc, id, payload('第 4 条反馈'))).toThrow('Too many');
  });

  test('banned devices and a refused attestation cannot register or send', async () => {
    clock = fixture.now + 1000;
    const { svc, dir } = make();
    const id = await registered(svc);
    writeFileSync(join(dir, 'banned.txt'), `${id}\n`);
    expect(() => send(svc, id)).toThrow('may not send');
    await expect(
      svc.register({ challenge: fixture.wrongApp.challenge, chain: fixture.wrongApp.chain }, '3.3.3.3'),
    ).rejects.toThrow('wrong app');
  });

  test('one network can register only a few devices a day', async () => {
    clock = fixture.now + 1000;
    const { svc } = make();
    const leaves = [fixture.tee, fixture.strongbox, fixture.wrongApp, fixture.wrongKey, fixture.unlockedBoot];
    for (const l of leaves)
      await svc.register({ challenge: l.challenge, chain: l.chain }, '9.9.9.9').catch(() => undefined);
    await expect(
      svc.register({ challenge: fixture.software.challenge, chain: fixture.software.chain }, '9.9.9.9'),
    ).rejects.toThrow('Too many');
  });
});
