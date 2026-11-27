import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { quarterMonths } from '../public/calendar.js';
import { KPI_SCALE, hundredths, normalizeTaskValue, percentage } from '../public/task-math.js';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const percentPattern = /^\d{1,16}\.\d{2}$/;

function verifiedBlocks(source, roster, confirmedMatches) {
  const matches = new Map();
  for (const block of source.blocks.filter(item => item.match_state === 'exact')) {
    const row = block.matched_source_row;
    if (!roster.has(row) || matches.has(row)) throw new Error('Duplicated or invalid verified match');
    matches.set(row, block);
  }
  for (const [overviewRow, sheetIndex, blockRow] of confirmedMatches) {
    const block = source.blocks.find(item => item.sheet_index === sheetIndex && item.name_row === blockRow);
    if (!block || block.match_state !== 'unmatched' || !roster.has(overviewRow)
      || matches.has(overviewRow) || [...matches.values()].includes(block)) {
      throw new Error('Invalid confirmed match');
    }
    matches.set(overviewRow, block);
  }
  return matches;
}

function sourceResult(goal, block) {
  if (![goal.weight_pct, goal.completion_pct, goal.contribution_pct].every(value => (
    typeof value === 'string' && percentPattern.test(value)
  )) || typeof goal.contribution_units !== 'string' || !/^\d{1,28}$/.test(goal.contribution_units)) {
    throw new Error('Missing or invalid quarterly goal percentage');
  }
  const weight = hundredths(goal.weight_pct);
  if (weight < 1n || weight > 10_000n) throw new Error('Invalid quarterly goal weight');
  if (percentage(BigInt(goal.contribution_units), KPI_SCALE / 100n) !== goal.contribution_pct) {
    throw new Error('Cached contribution does not match its precise value');
  }
  return {
    active: true,
    completion_pct: goal.completion_pct,
    contribution_pct: goal.contribution_pct,
    contribution_units: goal.contribution_units,
    value_target_text: goal.value_target == null ? goal.target_source?.trim() || null : null,
    value_fact_text: goal.value_fact == null ? goal.fact_source?.trim() || null : null,
    fact_missing: goal.value_fact == null && !goal.fact_source?.trim(),
    comment: goal.comment,
    calculation: goal.calculation_kind,
    sheet: block.sheet_index,
    row: goal.row_no,
  };
}

export function importEsteoQuarterGoals(database, source, confirmedMatches = []) {
  if (source.format !== 'esteo-hr-kpi-cache-v1' || source.brand_code !== 'ESTEO'
    || quarterMonths(source.period).length !== 3 || !/^[a-f0-9]{64}$/.test(source.source_sha256)
    || !Array.isArray(source.employees) || !Array.isArray(source.blocks)
    || source.blocks.some(block => !Array.isArray(block.quarter_goals))) {
    throw new Error('Expected an ESTEO extract created with --quarter-goals');
  }
  const roster = new Map(source.employees.map(person => [person.source_row, person]));
  if (roster.size !== source.employees.length) throw new Error('Duplicated Overview row');
  const keyFor = person => {
    if (!Number.isInteger(person.display_no) || person.display_no < 1) throw new Error('Invalid internal employee number');
    return `ESTEO-${String(person.display_no).padStart(4, '0')}`;
  };
  const matches = verifiedBlocks(source, roster, confirmedMatches);
  database.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  try {
    const sourceMetadata = database.prepare("SELECT value FROM settings WHERE key='prepared_workbook'").get();
    if (!sourceMetadata) throw new Error('Expected the prepared ESTEO database');
    const prepared = JSON.parse(sourceMetadata.value);
    if (prepared.source_sha256 !== source.source_sha256 || prepared.period !== source.period) {
      throw new Error('Workbook does not match the source of the prepared database');
    }
    if (!database.prepare('SELECT 1 FROM quarters WHERE quarter=?').get(source.period)) {
      throw new Error('The workbook quarter is missing from the prepared database');
    }
    database.exec(schema);
    const marker = `esteo_quarter_goals_${source.period}`;
    if (database.prepare('SELECT 1 FROM settings WHERE key=?').get(marker)) throw new Error('Workbook goals already imported');
    const existing = database.prepare('SELECT 1 FROM quarter_goals WHERE quarter=? AND employee_id=? LIMIT 1');
    const employeeQuery = database.prepare(`SELECT e.id, e.full_name, e.archived_at
      FROM employees e JOIN brands b ON b.id=e.directory_brand_id
      WHERE b.code='ESTEO' AND e.employee_key=?`);
    const insertSet = database.prepare('INSERT INTO quarter_goal_sets(quarter,employee_id) VALUES (?,?)');
    const insert = database.prepare(`INSERT INTO quarter_goals
      (id,quarter,employee_id,title,description,weight_pct,value_target,value_fact,source_result,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const now = new Date().toISOString();
    let goals = 0;
    let employees = 0;
    const missingGoals = [];
    const missingFacts = [];
    const differences = [];
    for (const [overviewRow, person] of roster) {
      const employeeKey = keyFor(person);
      const employee = employeeQuery.get(employeeKey);
      if (!employee || employee.full_name !== person.full_name || employee.archived_at) {
        throw new Error(`Prepared employee does not match Overview row ${overviewRow}`);
      }
      const block = matches.get(overviewRow);
      if (!block?.quarter_goals.length) {
        missingGoals.push(employeeKey);
        continue;
      }
      if (existing.get(source.period, employee.id)) throw new Error(`Quarter already has goals for Overview row ${overviewRow}`);
      insertSet.run(source.period, employee.id);
      let weightTotal = 0n;
      let contributionTotal = 0n;
      for (const goal of block.quarter_goals) {
        const cached = sourceResult(goal, block);
        const title = goal.title.trim();
        const description = goal.flags.includes('TITLE_TRUNCATED') && goal.title_source && !goal.description.startsWith(goal.title_source)
          ? [goal.title_source, goal.description].filter(Boolean).join('\n\n')
          : goal.description;
        if (!title || title.length > 200 || description.length > 4000) throw new Error('Invalid goal title or description');
        if (cached.fact_missing) missingFacts.push({ employeeKey, sheet: block.sheet_index, row: goal.row_no });
        weightTotal += hundredths(goal.weight_pct);
        contributionTotal += BigInt(cached.contribution_units);
        insert.run(randomUUID(), source.period, employee.id, title, description, goal.weight_pct,
          normalizeTaskValue(goal.value_target), normalizeTaskValue(goal.value_fact), JSON.stringify(cached), now, now);
        goals++;
      }
      if (weightTotal !== 10_000n) throw new Error(`Quarterly goal weights differ from 100% on Overview row ${overviewRow}`);
      const importedKpi = percentage(contributionTotal, KPI_SCALE / 100n);
      if (importedKpi !== person.quarter_kpi_pct) differences.push({ employeeKey, overviewRow, importedKpi, originalKpi: person.quarter_kpi_pct });
      employees++;
    }
    if (!goals || database.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid prepared goal database');
    const summary = { period: source.period, goals, employees, missingGoals, missingFacts, differences };
    database.prepare('INSERT INTO settings(key,value) VALUES (?,?)')
      .run(marker, JSON.stringify({ source_sha256: source.source_sha256, imported_at: now, ...summary }));
    database.exec('COMMIT');
    return summary;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [extractPath, databasePath, targetPath, ...choices] = process.argv.slice(2);
  if (!extractPath || !databasePath || !targetPath) {
    throw new Error('Provide extract.json, the prepared database, and a new database path');
  }
  const source = JSON.parse(readFileSync(extractPath, 'utf8'));
  const matches = choices.map(value => {
    if (!/^\d+:\d+:\d+$/.test(value)) throw new Error('Use OverviewRow:ZeroBasedSheetIndex:BlockRow for confirmed matches');
    return value.split(':').map(Number);
  });
  const destination = resolve(targetPath);
  const original = new DatabaseSync(resolve(databasePath), { readOnly: true });
  try {
    mkdirSync(dirname(destination), { recursive: true });
    closeSync(openSync(destination, 'wx', 0o600));
    try {
      await backup(original, destination);
      const staged = new DatabaseSync(destination);
      try { console.log(JSON.stringify(importEsteoQuarterGoals(staged, source, matches))); }
      finally { staged.close(); }
    } catch (error) {
      unlinkSync(destination);
      throw error;
    }
  } finally {
    original.close();
  }
}
