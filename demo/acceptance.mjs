import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { signBody, makeKey } from '../src/trust/signatures.mjs';
import { at, declaration, issue, mergeProof, mergeRequest, presence, review, room, roster, signedAct, setupIdentity } from './fixture.mjs';

const cli = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'classroom-desk-'));
const db = join(temp, 'demo.sqlite');
try {
  const run = (args, document, exit = 0) => {
    const answer = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '-'],
      { input: JSON.stringify(document), encoding: 'utf8' });
    assert.equal(answer.status, exit, answer.stderr);
    return JSON.parse(exit ? answer.stderr : answer.stdout);
  };
  const put = (id, who, seconds, raw) => run([db, 'submit', who, at(seconds), id], raw).result;
  const view = (name, args, seconds, who = 'audit') => run([db, 'query', who, at(seconds)], { view: name, args });
  const init = run([db, 'init', 'admin', at(0), 'init'], roster).result;
  put('east', 'admin', 1, room());
  const who = setupIdentity(put);
  const session = presence(put, who, 'east-a');
  const first = put('first', who.id, 13, declaration('first', session, who));
  review(put, first, 14);
  const packet = issue(put, first, 15);
  assert.equal('person' in packet.body, false);
  const proposed = put('fair', 'reviewer', 16, { kind: 'exhibit', room: 'east', label: '合成展示',
    starts: at(20), ends: at(200), capacity: 2, desks: ['desk-a'] });
  put('fair-ready', 'admin', 17, { kind: 'approve-exhibit', exhibit: proposed.exhibit, note: '场次审核' });
  const signedIn = put('arrival', 'checker', 20, { kind: 'exhibit-checkin', exhibit: proposed.exhibit, desk: 'desk-a',
    certificate: packet });
  assert.equal(signedIn.seatsLeft, 1);
  const edition = put('edition', 'admin', 21, { kind: 'status-edition', room: 'east', audience: 'showcase', seconds: 100 });
  const isolated = put('pause', 'guardian', 22, { kind: 'suspend', person: who.id, reason: '更换登记公钥' });
  const rejected = run([db, 'submit', who.id, at(23), 'after'], declaration('after', session, who, { topic: 'after', counter: 2 }), 1);
  assert.equal(rejected.code, 'session_active');
  assert.equal(view('verify', { certificate: packet, audience: 'showcase' }, 23, 'checker').status, 'identity-changed');
  assert.equal(view('exhibit', { exhibit: proposed.exhibit }, 23).attended, 1);
  const offline = run(['offline-verify', at(23)], {
    publicKey: init.publicKey, certificate: packet, edition,
    scope: { site: init.site, room: 'east', audience: 'showcase' },
  });
  assert.equal(offline.supportedAt, Date.parse(at(21)));
  assert.equal(offline.eligibleAtEdition, true);
  const key = makeKey();
  const recovery = put('recovery', 'registry', 24, { kind: 'recovery-start', person: who.id, publicKey: key.publicKey, note: '重新核对身份' });
  put('recovery-proved', who.id, 25, { kind: 'recovery-proof', recovery: recovery.recovery,
    signature: signBody(key.privateKey, 'recovery', recovery) });
  const rebound = put('new-key', 'guardian', 26, { kind: 'recovery-confirm', recovery: recovery.recovery, ends: at(900), note: '独立复核' });
  const replacement = presence(put, { ...who, key, credential: rebound.credential }, 'east-a', 'new', 28);
  assert.equal(replacement.epoch, isolated.epoch);
  const historical = view('certificate-chain', { certificate: packet.body.id, material: first.material }, 30);
  assert.equal(historical.proof.proofValid, true);
  assert.equal(historical.status, 'identity-changed');
  // 两个登记员分别为同一练习者建档；后来发现确为同一人，走独立审核的合并流程。
  const twin = setupIdentity(put, 'student-b', 'east', 32);
  const twinSession = presence(put, twin, 'east-b', 'twin', 34, 'host');
  const twinPiece = put('twin-piece', twin.id, 37, declaration('twin-piece', twinSession, twin));
  review(put, twinPiece, 38);
  const twinPacket = issue(put, twinPiece, 39);
  const merge = mergeRequest(put, 'merge-request', 40, who, twin, ['east']);
  mergeProof(put, 'merge-proof-main', { ...who, credential: rebound.credential, key, epoch: isolated.epoch }, merge, init.site, 41);
  mergeProof(put, 'merge-proof-twin', twin, merge, init.site, 41);
  const settled = signedAct('settle', twinSession, twin, 2, { kind: 'exit', reason: '合并前本人签退' });
  put('settle', twin.id, 42, settled);
  put('close-survivor', 'host', 42, { kind: 'end', session: replacement.session, reason: '合并前现场收尾' });
  const approved = put('merge-approve', 'guardian', 43, { kind: 'merge-confirm', merge: merge.merge,
    note: '两份持有证明与课堂范围独立核准' });
  assert.deepEqual(approved.rooms, ['east']);
  assert.equal(view('merge-case', { merge: merge.merge }, 44, 'guardian').status, 'confirmed');
  const oldTwin = run([db, 'submit', 'host', at(44), 'merged-twin'], { kind: 'challenge', person: twin.id,
    room: 'east', seat: 'east-b', credential: twin.credential }, 1);
  assert.equal(oldTwin.code, 'identity_merged');
  const survivorAgain = presence(put, { id: who.id, key, credential: rebound.credential, target: 'east' },
    'east-a', 'survivor-after-merge', 45);
  assert.equal(survivorAgain.epoch, isolated.epoch);
  const mergeAudit = view('audit', {}, 47);
  assert.equal(mergeAudit.status, 'verified');
  console.log(JSON.stringify({ arrival: signedIn.seatsLeft, closed: isolated.sessions.length, denied: rejected.code,
    replacementEpoch: replacement.epoch, historical: historical.proof.proofValid, merged: approved.merge,
    mergedRooms: approved.rooms.length, oldIdentity: oldTwin.code, verified: mergeAudit.through }));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
