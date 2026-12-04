import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, mergeProof, mergeRequest, signedAct } from '../demo/fixture.mjs';
import { setup } from './support.mjs';

function pair(f) {
  return { a: f.identity('student-a', 'east', 3), b: f.identity('student-b', 'east', 6) };
}

function proveMerge(f, request, a, b, seconds) {
  for (const [id, who] of [['survivor', a], ['absorbed', b]]) {
    mergeProof(f.put, 'merge-proof-' + id, who, request, f.initialized.result.site, seconds);
  }
}

test('duplicate identities merge only after both proofs and independent approval', (t) => {
  const f = setup(t);
  const { a, b } = pair(f);
  const opened = mergeRequest(f.put, 'merge-open', 9, a, b, ['east']);
  assert.throws(() => f.put('early', 'guardian', 10, { kind: 'merge-confirm', merge: opened.merge,
    note: '尚未证明' }), { code: 'merge_proof' });
  proveMerge(f, opened, a, b, 10);
  const caseFile = f.view('merge-case', { merge: opened.merge }, 11, 'audit');
  assert.equal(caseFile.status, 'proved');
  assert.equal(caseFile.survivorProved, true);
  assert.equal(caseFile.absorbedProved, true);
  assert.throws(() => f.put('self-approve', 'registry', 11, { kind: 'merge-confirm', merge: opened.merge,
    note: '登记员自批' }), { code: 'role' });
  assert.throws(() => f.put('reviewer', 'reviewer', 11, { kind: 'merge-confirm', merge: opened.merge,
    note: '审核人越权' }), { code: 'role' });
  const merged = f.put('merged', 'guardian', 12, { kind: 'merge-confirm', merge: opened.merge,
    note: '双方证明与独立核准' });
  assert.equal(merged.survivor, a.id);
  assert.equal(merged.absorbed, b.id);
  assert.deepEqual(merged.rooms, ['east']);
  assert.equal(merged.credentials.length, 1);
  const after = f.view('merge-case', { merge: opened.merge }, 12);
  assert.equal(after.status, 'confirmed');
  assert.equal(after.confirmedBy, 'guardian');
});

test('after merge the old identity cannot open new presence and only the survivor credential is accepted', (t) => {
  const f = setup(t);
  const { a, b } = pair(f);
  const opened = mergeRequest(f.put, 'merge-open', 9, a, b, ['east']);
  proveMerge(f, opened, a, b, 10);
  f.put('merged', 'guardian', 11, { kind: 'merge-confirm', merge: opened.merge, note: '核准承继' });
  assert.throws(() => f.put('old-challenge', 'host', 12, { kind: 'challenge',
    person: b.id, room: 'east', seat: 'east-a', credential: b.credential }), { code: 'identity_merged' });
  assert.throws(() => f.put('old-key', 'host', 12, { kind: 'challenge',
    person: a.id, room: 'east', seat: 'east-a', credential: b.credential }), { code: 'credential_scope' });
  const absorbed = f.view('person', { person: b.id }, 12, 'registry');
  assert.equal(absorbed.mergedInto, a.id);
  assert.equal(absorbed.epoch, 2);
  assert.equal(f.open(a, 'east-a', 'carry', 13).person, a.id);
  assert.equal(f.view('audit', {}, 15).status, 'verified');
});

test('pre-merge work remains verifiable under its original identity and stamps', (t) => {
  const f = setup(t);
  const a = f.identity('student-a', 'east', 3);
  const b = f.identity('student-b', 'east', 6);
  const first = f.open(a, 'east-a', 'a', 10);
  const second = f.open(b, 'east-b', 'b', 12);
  const x = f.item('piece-a', a, first, 14);
  const y = f.item('piece-b', b, second, 15);
  f.decide(x, 16);
  f.decide(y, 17);
  const xc = f.packet(x, 18);
  const yc = f.packet(y, 19);
  assert.notEqual(xc.body.alias, yc.body.alias);
  for (const [who, session, id] of [[a, first, 'leave-a'], [b, second, 'leave-b']]) {
    f.put(id, who.id, 20, signedAct(id, session, who, 2, { kind: 'exit', reason: '合并前离开' }));
  }
  const merged = mergeRequest(f.put, 'merge-open', 21, a, b, ['east']);
  proveMerge(f, merged, a, b, 22);
  f.put('merge', 'guardian', 23, { kind: 'merge-confirm', merge: merged.merge, note: '核实同一人' });
  // 旧声明、旧签名与旧审核链都能按原身份查证，且各自仍通过签名复验。
  assert.equal(f.view('declaration-proof', { declaration: x.id }, 24).proofValid, true);
  assert.equal(f.view('declaration-proof', { declaration: y.id }, 24).proofValid, true);
  assert.equal(f.view('declaration-proof', { declaration: x.id }, 24).credential, a.credential);
  assert.equal(f.view('declaration-proof', { declaration: y.id }, 24).credential, b.credential);
  assert.equal(f.view('certificate-chain', { certificate: xc.body.id, material: x.material }, 24).proof.proofValid, true);
  const personA = f.view('person', { person: a.id }, 24, 'registry');
  assert.equal(personA.mergedInto, null);
  const personB = f.view('person', { person: b.id }, 24, 'audit');
  assert.equal(personB.mergedInto, a.id);
  assert.equal(personB.merge.id, merged.merge);
  const survivorItems = f.view('revisions', { room: 'east', person: a.id, topic: 'worksheet' }, 24, 'audit').items;
  assert.deepEqual(survivorItems.map((row) => row.id), [x.id]);
  assert.equal(survivorItems[0].certificateStatus, 'current');
  const absorbedItems = f.view('revisions', { room: 'east', person: b.id, topic: 'worksheet' }, 24, 'audit').items;
  assert.deepEqual(absorbedItems.map((row) => row.id), [y.id]);
  assert.equal(absorbedItems[0].certificateStatus, 'identity-changed');
  assert.equal(f.view('audit', {}, 24).status, 'verified');
});

test('pending same-topic declarations require the reviewer to keep exactly one version', (t) => {
  const f = setup(t);
  const a = f.identity('student-a', 'east', 3);
  const b = f.identity('student-b', 'east', 6);
  const first = f.open(a, 'east-a', 'a', 10);
  const second = f.open(b, 'east-b', 'b', 12);
  const x = f.item('piece-a', a, first, 14);
  const y = f.item('piece-b', b, second, 15);
  for (const [who, session, id] of [[a, first, 'leave-a'], [b, second, 'leave-b']]) {
    f.put(id, who.id, 16, signedAct(id, session, who, 2, { kind: 'exit', reason: '合并前离开' }));
  }
  const merged = mergeRequest(f.put, 'merge-open', 17, a, b, ['east']);
  proveMerge(f, merged, a, b, 18);
  assert.throws(() => f.put('no-choice', 'guardian', 19, { kind: 'merge-confirm', merge: merged.merge,
    note: '缺选择' }), { code: 'merge_topic_choice' });
  const choose = { kind: 'merge-retain', merge: merged.merge, declaration: y.id, note: '保留本轮修订' };
  assert.throws(() => f.put('not-independent', 'guardian', 19, choose), { code: 'role' });
  assert.throws(() => f.put('self-choice', b.id, 19, { ...choose, note: '本人保留' }), { code: 'staff' });
  assert.equal(f.put('choose', 'reviewer', 19, choose).retained, y.id);
  const done = f.put('merged', 'guardian', 20, { kind: 'merge-confirm', merge: merged.merge,
    note: '保留同题唯一版本' });
  assert.equal(done.epoch, 2);
  const inbox = f.view('review-inbox', { room: 'east' }, 21, 'reviewer');
  assert.deepEqual(inbox.items.map((row) => row.id), [y.id]);
  assert.equal(inbox.items[0].status, 'ready');
  const decisions = f.view('revisions', { room: 'east', person: a.id, topic: 'worksheet' }, 21, 'reviewer');
  assert.deepEqual(decisions.items.map((row) => row.id), [x.id, y.id]);
  assert.deepEqual(decisions.items.map((row) => row.decision), ['merge-superseded', null]);
  assert.equal(f.view('revisions', { room: 'east', person: a.id, topic: 'worksheet' }, 21).items[1].retained_by, 'reviewer');
  const accepted = f.decide(y, 22);
  assert.equal(accepted.decision, 'accept');
  const packet = f.packet(y, 23);
  assert.equal(packet.body.room, 'east');
  // 被承继的声明用现行身份的凭据签发，但历史签名仍按原身份记录。
  const chain = f.view('certificate-chain', { certificate: packet.body.id, material: y.material }, 23);
  assert.equal(chain.proof.decision, 'accept');
  assert.equal(chain.proof.reviewer, 'reviewer');
  assert.equal(f.view('audit', {}, 23).status, 'verified');
});

test('a merged identity counts once per showcase but both historical arrivals remain auditable', (t) => {
  const f = setup(t);
  const a = f.identity('student-a', 'east', 3);
  const b = f.identity('student-b', 'east', 6);
  const first = f.open(a, 'east-a', 'a', 10);
  const second = f.open(b, 'east-b', 'b', 12);
  const x = f.item('piece-a', a, first, 14);
  const y = f.item('piece-b', b, second, 15);
  f.decide(x, 16);
  f.decide(y, 17);
  const xc = f.packet(x, 18);
  const yc = f.packet(y, 19);
  f.put('fair', 'reviewer', 20, { kind: 'exhibit', room: 'east', label: '合并别名展评',
    starts: at(24), ends: at(120), capacity: 3, desks: ['desk-a'] });
  f.put('open', 'admin', 21, { kind: 'approve-exhibit', exhibit: 'fair', note: '场次核准' });
  f.put('arrive-a', 'checker', 24, { kind: 'exhibit-checkin', exhibit: 'fair', desk: 'desk-a', certificate: xc });
  f.put('arrive-b', 'checker', 25, { kind: 'exhibit-checkin', exhibit: 'fair', desk: 'desk-a', certificate: yc });
  assert.equal(f.view('exhibit', { exhibit: 'fair' }, 25, 'checker').attended, 2);
  for (const [who, session, id] of [[a, first, 'leave-a'], [b, second, 'leave-b']]) {
    f.put(id, who.id, 26, signedAct(id, session, who, 2, { kind: 'exit', reason: '合并前离开' }));
  }
  const merged = mergeRequest(f.put, 'merge-open', 27, a, b, ['east']);
  proveMerge(f, merged, a, b, 28);
  f.put('merge', 'guardian', 29, { kind: 'merge-confirm', merge: merged.merge, note: '两场同名到场核实' });
  const ledger = f.view('exhibit', { exhibit: 'fair' }, 30, 'checker');
  assert.equal(ledger.attended, 1);
  assert.equal(ledger.items.length, 2);
  assert.deepEqual(ledger.items.map((row) => row.alias).sort(), [xc.body.alias, yc.body.alias].sort());
  assert.equal(ledger.capacity, 3);
  const firstAgain = { kind: 'exhibit-checkin', exhibit: 'fair', desk: 'desk-a', certificate: xc };
  assert.throws(() => f.put('again', 'checker', 31, firstAgain), { code: 'exhibit_duplicate' });
  // 另一场次的到场仍按各场规则独立计人。
  f.put('other', 'reviewer', 32, { kind: 'exhibit', room: 'east', label: '另一场次',
    starts: at(34), ends: at(100), capacity: 2, desks: ['desk-a'] });
  f.put('other-open', 'admin', 33, { kind: 'approve-exhibit', exhibit: 'other', note: '另一场核准' });
  const other = f.put('other-arrive', 'checker', 34, { kind: 'exhibit-checkin', exhibit: 'other', desk: 'desk-a', certificate: xc });
  assert.equal(other.seatsLeft, 1);
  assert.equal(f.view('audit', {}, 34).status, 'verified');
});

test('merge is refused while an identity still has a live session that must be closed out', (t) => {
  const f = setup(t);
  const a = f.identity('student-a', 'east', 3);
  const b = f.identity('student-b', 'east', 6);
  const live = f.open(b, 'east-b', 'b', 10);
  const merged = mergeRequest(f.put, 'merge-open', 13, a, b, ['east']);
  proveMerge(f, merged, a, b, 14);
  assert.throws(() => f.put('too-early', 'guardian', 15, { kind: 'merge-confirm', merge: merged.merge,
    note: '会话未收尾' }), { code: 'merge_active' });
  const left = signedAct('leave', live, b, 1, { kind: 'exit', reason: '合并前离开' });
  f.put('leave', b.id, 16, left);
  const done = f.put('merged', 'guardian', 17, { kind: 'merge-confirm', merge: merged.merge,
    note: '收尾后合并' });
  assert.deepEqual(done.sessions, []);
  assert.equal(f.view('audit', {}, 17).status, 'verified');
});
