import { checkSignature } from '../trust/signatures.mjs';
import { canonical, code, expect, fields, ordered, random, text, utc } from '../trust/values.mjs';
import { declarationBy } from '../work/declarations.mjs';
import { personAny, personBy, role, roomBy, roomRole } from './roster.mjs';
import { closeMany } from '../ceremony/sessions.mjs';

function activeKey(db, person) {
  const key = db.get('SELECT * FROM credentials WHERE person=? AND revoked IS NULL ORDER BY epoch DESC,id LIMIT 1', person.id);
  expect(key && key.epoch === person.epoch, 'merge_credential', '双方须各持有有效凭据才能证明身份');
  return key;
}

function mergeBody(db, row) {
  return {
    site: db.get('SELECT site FROM settings WHERE singleton=1').site,
    merge: row.id, survivor: row.survivor, absorbed: row.absorbed,
    rooms: JSON.parse(row.rooms), nonce: row.nonce, expires: row.expires,
  };
}

function unsigned(db, id) {
  const row = db.get('SELECT * FROM merges WHERE id=?', id);
  expect(row, 'merge', '没有此合并申请');
  return row;
}

function openMergeRow(db, id, at) {
  const row = unsigned(db, code(id));
  expect(row.ended === null && at < row.expires, 'merge_status', '合并申请不可办理');
  return row;
}

function clearIdentity(db, id) {
  const row = personBy(db, id);
  expect(row.merged_into === null, 'merge_identity', '该身份已经并入另一身份');
  expect(row.suspended === null, 'merge_identity', '暂停中的身份不能直接合并');
  expect(!db.get('SELECT id FROM recoveries WHERE person=? AND ended IS NULL', row.id),
    'merge_active', '该身份还有未结束的恢复申请');
  expect(!db.get('SELECT id FROM merges WHERE (survivor=? OR absorbed=?) AND ended IS NULL', row.id, row.id),
    'merge_pending', '该身份已有待审核的合并申请');
  return row;
}

export function openMerge(db, ctx, raw) {
  fields(raw, ['kind', 'survivor', 'absorbed', 'rooms', 'note'], ['expires']);
  role(db, ctx.actor, ['registrar']);
  text(raw.note);
  const survivor = clearIdentity(db, code(raw.survivor));
  const absorbed = clearIdentity(db, code(raw.absorbed));
  expect(survivor.id !== absorbed.id, 'merge_identity', '合并在两个不同身份之间办理');
  const rooms = ordered(raw.rooms, 1, 12, code).map((id) => roomBy(db, id).id);
  // 承继范围只取被并入身份已有成员资格的课次，并由双方与担保人明确核准。
  for (const room of rooms) {
    const membership = db.get('SELECT admitted FROM memberships WHERE person=? AND room=? AND removed IS NULL',
      absorbed.id, room);
    expect(membership, 'merge_scope', '被并入身份在此课堂没有可承继的成员资格');
  }
  const survivorKey = activeKey(db, survivor);
  const absorbedKey = activeKey(db, absorbed);
  const nonce = random();
  const expires = raw.expires === undefined ? ctx.at + 15 * 60000 : utc(raw.expires);
  expect(expires > ctx.at && expires <= ctx.at + 15 * 60000, 'merge_time', '合并办理时限不正确');
  db.run('INSERT INTO merges(id,survivor,absorbed,opener,opened,expires,rooms,note,nonce,survivor_credential,absorbed_credential) ' +
    'VALUES(?,?,?,?,?,?,?,?,?,?,?)', ctx.id, survivor.id, absorbed.id, ctx.actor, ctx.at, expires,
    canonical(rooms), text(raw.note), nonce, survivorKey.id, absorbedKey.id);
  return { merge: ctx.id, survivor: survivor.id, absorbed: absorbed.id, rooms, nonce, expires };
}

export function mergeProof(db, ctx, raw) {
  fields(raw, ['kind', 'merge', 'signature']);
  const row = openMergeRow(db, raw.merge, ctx.at);
  const who = personBy(db, ctx.actor);
  const side = who.id === row.survivor ? 'survivor' : who.id === row.absorbed ? 'absorbed' : null;
  expect(side, 'merge_actor', '仅参与合并的两个身份可提交持有证明');
  expect(row[side + '_proof'] === null, 'merge_proof', '该身份已提交持有证明');
  const key = activeKey(db, who);
  checkSignature(key.pub, 'merge',
    { ...mergeBody(db, row), action: 'merge', credential: key.id, person: who.id, epoch: who.epoch }, raw.signature);
  db.run('UPDATE merges SET ' + side + '_proof=? WHERE id=?', raw.signature, row.id);
  return { merge: row.id, person: who.id, status: 'proved' };
}

export function collisionGroups(db, row, pending) {
  const grouped = new Map();
  for (const item of pending) {
    const key = item.room + '\0' + item.topic;
    const group = grouped.get(key) ?? [];
    group.push(item);
    grouped.set(key, group);
  }
  return [...grouped.values()].filter((items) =>
    items.some((item) => item.person === row.survivor) && items.some((item) => item.person === row.absorbed));
}

// 同题并且双方各有一份待审声明时，由独立审核人指定唯一可继续的版本。
// 另一份以明确的审核决定留档，不会被自动合并成一份，也不借用对方的签名。
export function retainVersion(db, ctx, raw) {
  fields(raw, ['kind', 'merge', 'declaration', 'note']);
  const row = unsigned(db, code(raw.merge));
  expect(row.ended === null && ctx.at < row.expires, 'merge_status', '合并申请不可办理');
  const item = declarationBy(db, raw.declaration);
  expect(item.person === row.survivor || item.person === row.absorbed, 'merge_topic_choice', '该声明不属于合并双方');
  roomRole(db, ctx.actor, item.room, ['reviewer']);
  expect(ctx.actor !== row.opener && ctx.actor !== item.person, 'independent', '审核人需要独立');
  expect(item.decision === null, 'merge_topic_choice', '该声明已经有审核决定');
  const group = collisionGroups(db, row, pendingFor(db, ctx, row))
    .find((entries) => entries.some((entry) => entry.id === item.id));
  expect(group, 'merge_topic_choice', '只有同题两边的待审声明需要选择版本');
  const note = text(raw.note);
  for (const entry of group) {
    if (entry.id === item.id) continue;
    db.run("UPDATE declarations SET reviewer=?,decision='merge-superseded',decided=?,note=? WHERE id=?",
      ctx.actor, ctx.at, note, entry.id);
  }
  db.run('UPDATE declarations SET retained_by=?,retained_at=? WHERE id=?', ctx.actor, ctx.at, item.id);
  return { merge: row.id, retained: item.id, superseded: group.filter((entry) => entry.id !== item.id).map((entry) => entry.id) };
}

export function pendingFor(db, ctx, row) {
  const rooms = JSON.parse(row.rooms);
  const items = db.all('SELECT * FROM declarations WHERE person IN (?,?) AND decision IS NULL ORDER BY submitted,id',
    row.survivor, row.absorbed);
  for (const item of items) {
    if (rooms.includes(item.room)) continue;
    db.run("UPDATE declarations SET reviewer=?,decision='merge-out-of-scope',decided=?,note=? WHERE id=?",
      ctx.actor, ctx.at, '合并案未承继此课堂的待审声明', item.id);
  }
  return items.filter((item) => rooms.includes(item.room));
}

function adopt(db, ctx, row, pending) {
  for (const item of pending) {
    if (item.person === row.survivor) continue;
    db.run('UPDATE declarations SET adopted_merge=?,adopted_person=?,adopted_epoch=?,adopted_by=?,adopted_at=? WHERE id=?',
      row.id, row.survivor, personBy(db, row.survivor).epoch, ctx.actor, ctx.at, item.id);
  }
}

function carryMembership(db, ctx, row) {
  for (const room of JSON.parse(row.rooms)) {
    const membership = db.get('SELECT person FROM memberships WHERE person=? AND room=?', row.survivor, room);
    if (membership) db.run('UPDATE memberships SET removed=NULL WHERE person=? AND room=?', row.survivor, room);
    else db.run('INSERT INTO memberships VALUES(?,?,?,NULL)', row.survivor, room, ctx.at);
  }
}

// 后续再合并时，已承继的声明继续挂到最新的现行身份上。
function repointAdoptions(db, ctx, row) {
  const holder = personBy(db, row.survivor);
  db.run('UPDATE declarations SET adopted_person=?,adopted_epoch=?,adopted_by=?,adopted_at=? ' +
    'WHERE adopted_person=? AND decision IS NULL', holder.id, holder.epoch, ctx.actor, ctx.at, row.absorbed);
}

export function mergeConfirm(db, ctx, raw) {
  fields(raw, ['kind', 'merge', 'note']);
  role(db, ctx.actor, ['guardian']);
  const row = openMergeRow(db, raw.merge, ctx.at);
  const note = text(raw.note);
  expect(row.survivor_proof && row.absorbed_proof, 'merge_proof', '双方均须先提交持有证明');
  expect(ctx.actor !== row.opener && ctx.actor !== row.survivor && ctx.actor !== row.absorbed,
    'merge_independence', '合并须由未参与登记与证明的担保人独立核准');
  for (const id of [row.survivor, row.absorbed]) {
    expect(!db.get('SELECT id FROM sessions WHERE person=? AND ended IS NULL', id),
      'merge_active', '须先收尾该身份的活动会话');
    expect(!db.get('SELECT id FROM challenges WHERE person=? AND closed IS NULL AND expires>?', id, ctx.at),
      'merge_active', '须先处理该身份待完成的现场挑战');
  }
  const pending = pendingFor(db, ctx, row);
  expect(!collisionGroups(db, row, pending).length, 'merge_topic_choice',
    '同题两边的待审声明须先由独立审核人保留唯一版本');
  adopt(db, ctx, row, pending);
  repointAdoptions(db, ctx, row);
  carryMembership(db, ctx, row);
  const absorbed = personBy(db, row.absorbed);
  db.run('UPDATE people SET epoch=epoch+1,suspended=?,reason=?,merged_into=?,merged=? WHERE id=?',
    ctx.at, 'merged', row.survivor, ctx.at, absorbed.id);
  const revoked = db.all('SELECT id FROM credentials WHERE person=? AND revoked IS NULL', absorbed.id);
  db.run('UPDATE credentials SET revoked=? WHERE person=? AND revoked IS NULL', ctx.at, absorbed.id);
  db.run('UPDATE recoveries SET ended=?,reason=? WHERE person=? AND ended IS NULL', ctx.at, 'merged', absorbed.id);
  const closed = closeMany(db, ctx, 'person', absorbed.id, 'identity-merged');
  const carried = closeMany(db, ctx, 'person', row.survivor, 'identity-merged');
  db.run('UPDATE merges SET confirmed_by=?,confirmed=?,ended=?,reason=? WHERE id=?', ctx.actor, ctx.at, ctx.at, note, row.id);
  return { merge: row.id, survivor: row.survivor, absorbed: absorbed.id, rooms: JSON.parse(row.rooms),
    epoch: absorbed.epoch + 1, credentials: revoked.map((entry) => entry.id), sessions: closed.sessions,
    challenges: closed.challenges, carriedSessions: carried.sessions, carriedChallenges: carried.challenges };
}

export function mergeCancel(db, ctx, raw) {
  fields(raw, ['kind', 'merge', 'note']);
  role(db, ctx.actor, ['guardian', 'registrar']);
  const row = openMergeRow(db, raw.merge, ctx.at);
  expect(ctx.actor === row.opener || role(db, ctx.actor, ['guardian']).role === 'guardian',
    'merge_scope', '只有发起人或担保人能取消');
  db.run('UPDATE merges SET ended=?,reason=? WHERE id=?', ctx.at, text(raw.note), row.id);
  return { merge: row.id, status: 'cancelled' };
}

export function inspectMerge(db, ctx, raw) {
  fields(raw, ['merge']);
  role(db, ctx.actor, ['audit', 'guardian', 'registrar']);
  const row = unsigned(db, code(raw.merge));
  const body = mergeBody(db, row);
  for (const [person, credential, proof] of [
    [row.survivor, row.survivor_credential, row.survivor_proof],
    [row.absorbed, row.absorbed_credential, row.absorbed_proof]]) {
    if (!proof) continue;
    const key = db.get('SELECT * FROM credentials WHERE id=?', credential);
    expect(key && key.person === person, 'merge_binding', '合并记录与凭据登记不符');
    checkSignature(key.pub, 'merge', { ...body, action: 'merge', credential: key.id, person, epoch: key.epoch }, proof);
  }
  const status = row.confirmed_by ? 'confirmed' : row.ended !== null ? 'cancelled' :
    ctx.at >= row.expires ? 'expired' : row.survivor_proof && row.absorbed_proof ? 'proved' : 'pending';
  return { merge: row.id, survivor: row.survivor, absorbed: row.absorbed, rooms: JSON.parse(row.rooms),
    status, opened: row.opened, expires: row.expires, preparedBy: row.opener, confirmedBy: row.confirmed_by,
    survivorProved: Boolean(row.survivor_proof), absorbedProved: Boolean(row.absorbed_proof),
    confirmed: row.confirmed, survivorCurrentEpoch: personAny(db, row.survivor).epoch,
    absorbedCurrentEpoch: personAny(db, row.absorbed).epoch };
}
