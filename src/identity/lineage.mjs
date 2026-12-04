import { expect } from '../trust/values.mjs';

// 已合并身份的当前承继人。合并链可以有多层，按登记时刻逐层走到当前身份。
export function canonicalPerson(db, personId) {
  let id = personId;
  for (let step = 0; step < 64; step += 1) {
    const entry = db.get('SELECT id,merged_into FROM people WHERE id=?', id);
    expect(entry, 'person', '教学身份未登记');
    if (entry.merged_into === null) return entry;
    id = entry.merged_into;
  }
  expect(false, 'merge_cycle', '身份合并关系不能成环');
}

export function lineageIds(db, personId) {
  const root = canonicalPerson(db, personId);
  const ids = [root.id];
  const pending = [root.id];
  while (pending.length) {
    const current = pending.pop();
    const children = db.all('SELECT id FROM people WHERE merged_into=? ORDER BY id', current);
    for (const child of children) {
      ids.push(child.id);
      pending.push(child.id);
    }
  }
  return ids;
}

export function lineageMembers(db, personId) {
  return lineageIds(db, personId).map((id) => db.get('SELECT * FROM people WHERE id=?', id));
}

export function mergedAfter(db, personId, submitted) {
  return db.get('SELECT * FROM merges WHERE confirmed IS NOT NULL AND confirmed>=? ' +
    'AND (survivor=? OR absorbed=?) ORDER BY confirmed,id LIMIT 1', submitted, personId, personId);
}

export function mergeFor(db, personId) {
  return db.get('SELECT * FROM merges WHERE confirmed IS NOT NULL AND (survivor=? OR absorbed=?) ' +
    'ORDER BY confirmed,id DESC LIMIT 1', personId, personId);
}

export function roomScope(db, merge) {
  return JSON.parse(merge.rooms);
}

export function holderOf(db, declaration) {
  return declaration.adopted_person ?? canonicalPerson(db, declaration.person).id;
}
