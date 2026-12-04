import { role, roomBy, roomRole, personAny, personBy } from '../identity/roster.mjs';
import { certificateBy, currentState } from '../work/certificates.mjs';
import { code, expect, fields, integer, one } from '../trust/values.mjs';

export function reviewInbox(db, ctx, raw) {
  fields(raw, ['room'], ['after', 'limit', 'state']);
  const room = roomBy(db, raw.room);
  roomRole(db, ctx.actor, room.id, ['reviewer', 'audit']);
  const after = raw.after === undefined ? '' : code(raw.after);
  const limit = integer(raw.limit ?? 25, 1, 100);
  const state = raw.state === undefined ? 'all' : one(raw.state, ['all', 'ready', 'identity-changed']);
  // 合并案明确承继的声明由现行身份继续审核；被并入身份的旧会话代次不再比较。
  const pending = db.all('SELECT d.id,d.material,d.topic,d.submitted,d.revision,d.adopted_epoch,d.adopted_person,' +
    's.epoch,p.epoch AS currentEpoch,p.suspended,m.removed FROM declarations d JOIN sessions s ON s.id=d.session ' +
    'JOIN people p ON p.id=COALESCE(d.adopted_person,d.person) ' +
    'LEFT JOIN memberships m ON m.person=COALESCE(d.adopted_person,d.person) AND m.room=d.room ' +
    'WHERE d.room=? AND d.decision IS NULL AND d.id>? ORDER BY d.id', room.id, after);
  const eligible = pending.map((row) => ({
    id: row.id, material: row.material, topic: row.topic, submitted: row.submitted, revision: row.revision,
    status: row.suspended === null && row.removed === null &&
      (row.adopted_person === null ? row.epoch === row.currentEpoch : row.adopted_epoch === row.currentEpoch)
      ? 'ready' : 'identity-changed',
  })).filter((row) => state === 'all' || row.status === state);
  const items = eligible.slice(0, limit);
  return { room: room.id, items, next: eligible.length > limit ? items.at(-1).id : null };
}

export function identityImpact(db, ctx, raw) {
  fields(raw, ['person'], ['after', 'limit']);
  role(db, ctx.actor, ['audit', 'guardian']);
  const person = personAny(db, raw.person);
  const after = raw.after === undefined ? '' : code(raw.after);
  const limit = integer(raw.limit ?? 25, 1, 80);
  const items = db.all('SELECT m.room AS id FROM memberships m WHERE m.person=? AND m.room>? ORDER BY m.room LIMIT ?',
    person.id, after, limit + 1);
  const rows = [];
  for (const { id } of items.slice(0, limit)) {
    const challenges = db.all('SELECT id FROM challenges WHERE person=? AND room=? AND expires>? AND closed IS NULL ORDER BY id',
      person.id, id, ctx.at).map((row) => row.id);
    const sessions = db.all('SELECT id FROM sessions WHERE person=? AND room=? AND expires>? AND ended IS NULL ORDER BY id',
      person.id, id, ctx.at).map((row) => row.id);
    const pending = db.all('SELECT id FROM declarations WHERE (person=? OR adopted_person=?) AND room=? AND decision IS NULL ORDER BY id',
      person.id, person.id, id).map((row) => row.id);
    const issued = db.all('SELECT c.id FROM certificates c JOIN declarations d ON d.id=c.declaration WHERE d.person=? AND d.room=? ORDER BY c.id',
      person.id, id).map(({ id }) => ({ id, status: currentState(db, certificateBy(db, id), ctx.at) }));
    rows.push({ id, challenges, sessions, pending, issued, current: issued.filter((row) => row.status === 'current').length });
  }
  return { person: person.id, epoch: person.epoch, suspended: person.suspended, items: rows,
    next: items.length > limit ? rows.at(-1).id : null };
}

export function reviewRevision(db, ctx, raw) {
  fields(raw, ['room', 'person', 'topic']);
  const room = roomBy(db, raw.room);
  roomRole(db, ctx.actor, room.id, ['reviewer', 'audit']);
  const person = personAny(db, raw.person);
  const topic = code(raw.topic);
  const revisions = db.all('SELECT d.id,d.person,d.adopted_person,d.previous,d.revision,d.material,d.assistance,' +
    'd.decision,d.reviewer,d.retained_by,d.retained_at,d.submitted,d.decided,d.note,c.id as certificate ' +
    'FROM declarations d LEFT JOIN certificates c ON c.declaration=d.id ' +
    'WHERE (d.person=? OR d.adopted_person=?) AND d.room=? AND d.topic=? ORDER BY d.submitted,d.id',
  person.id, person.id, room.id, topic);
  expect(revisions.length, 'declaration', '没有此类作品声明');
  const items = revisions.map((row) => ({
    ...row, certificateStatus: row.certificate ? currentState(db, certificateBy(db, row.certificate), ctx.at) : null,
  }));
  return { topic, room: room.id, items, origin: items[0].id, latest: items.at(-1).id };
}
