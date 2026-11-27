const liveReferences = {
  assignments:'teams', month_publications:'brands', quarter_publications:'brands',
  month_results:'employees', quarter_results:'employees',
};

export function historicalTablesToDetach(db) {
  return Object.entries(liveReferences).filter(([table,target])=>
    db.prepare(`PRAGMA foreign_key_list(${table})`).all().some(relation=>relation.table===target)
  ).map(([table])=>table);
}

export function detachHistoricalTables(db,schema,tables) {
  if (!tables.length) return;
  for (const table of tables) {
    const temporary=`${table}_detached`;
    const definition=schema.match(new RegExp(`^CREATE TABLE IF NOT EXISTS ${table}\\(.+$`,'m'))[0];
    db.exec(definition.replace(`IF NOT EXISTS ${table}`,temporary));
    const priorColumns=new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name));
    const fields=db.prepare(`PRAGMA table_info(${temporary})`).all().map(row=>row.name).filter(name=>priorColumns.has(name)).join(',');
    db.exec(`INSERT INTO ${temporary}(${fields}) SELECT ${fields} FROM ${table};`);
  }
  for (const kind of ['month','quarter']) {
    if (tables.includes(`${kind}_publications`)) db.exec(`DROP TRIGGER IF EXISTS ${kind}_current_release_valid`);
  }
  for (const table of tables) db.exec(`DROP TABLE ${table}; ALTER TABLE ${table}_detached RENAME TO ${table};`);
  db.exec(schema);
}
