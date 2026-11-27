"""Read the ESTEO HR workbook without Excel, macros, or external links."""

import argparse
from calendar import month_name
from collections import Counter
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP, localcontext
from difflib import SequenceMatcher
from hashlib import sha256
from io import BytesIO
from pathlib import Path, PurePosixPath
import json
import re
from xml.etree import ElementTree as ET
from zipfile import ZipFile


MAIN = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
RELATIONSHIP = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'
MAX_PART = 16 * 1024 * 1024
EMPTY = ('n', None, '0', '')


def xml(archive, name):
    if archive.getinfo(name).file_size > MAX_PART:
        raise ValueError('Workbook XML part exceeds the size limit.')
    content = archive.read(name)
    if re.search(rb'<!\s*(DOCTYPE|ENTITY)\b', content, re.I):
        raise ValueError('XML entity definitions are unsupported.')
    return ET.fromstring(content)


def nodes(parent, tag):
    return parent.findall(f'{MAIN}{tag}') if parent is not None else []


def inline_text(parent):
    return ''.join(node.text or '' for node in parent.iter(f'{MAIN}t'))


def column_index(label):
    index = 0
    for character in label:
        index = 26 * index + ord(character) - 64
    return index - 1


def workbook_rows(archive):
    book = xml(archive, 'xl/workbook.xml')
    refs = xml(archive, 'xl/_rels/workbook.xml.rels')
    worksheets = {
        ref.get('Id'): ref.get('Target') for ref in refs
        if ref.get('Type', '').endswith('/worksheet') and ref.get('TargetMode') != 'External'
    }
    strings = ([inline_text(item) for item in nodes(xml(archive, 'xl/sharedStrings.xml'), 'si')]
               if 'xl/sharedStrings.xml' in archive.namelist() else [])
    styles = xml(archive, 'xl/styles.xml')
    formats = {item.get('numFmtId'): item.get('formatCode', '') for item in nodes(styles.find(f'{MAIN}numFmts'), 'numFmt')}
    styles = [item.get('numFmtId') for item in nodes(styles.find(f'{MAIN}cellXfs'), 'xf')]
    for sheet_index, sheet in enumerate(nodes(book.find(f'{MAIN}sheets'), 'sheet')):
        target = worksheets.get(sheet.get(RELATIONSHIP))
        if not target:
            continue
        path = PurePosixPath(target.lstrip('/') if target.startswith('/') else f'xl/{target}')
        if path.parts[:2] != ('xl', 'worksheets') or '..' in path.parts:
            raise ValueError('Worksheet reference is outside the worksheet directory.')
        data = xml(archive, str(path)).find(f'{MAIN}sheetData')
        rows = {}
        for row in nodes(data, 'row'):
            cells = {}
            for cell in nodes(row, 'c'):
                address = re.fullmatch(r'([A-Z]{1,3})[1-9][0-9]*', cell.get('r', ''))
                if not address:
                    raise ValueError('Worksheet contains an invalid cell address.')
                cell_type = cell.get('t', 'n')
                value = cell.findtext(f'{MAIN}v')
                if cell_type == 's' and value is not None:
                    value = strings[int(value)]
                elif cell_type == 'inlineStr':
                    value = inline_text(cell)
                style = styles[int(cell.get('s', '0'))] if styles else ''
                cells[column_index(address[1])] = (cell_type, value, style, cell.findtext(f'{MAIN}f') or '')
            rows[int(row.get('r'))] = cells
        yield sheet_index, sheet.get('name'), rows


def text(cell):
    return (cell[1] or '').strip() if cell[0] in {'s', 'str', 'inlineStr'} else ''


def decimal(cell):
    try:
        number = Decimal(cell[1]) if cell[0] == 'n' and cell[1] is not None else None
        return number if number is not None and number.is_finite() else None
    except InvalidOperation:
        return None


def numeric_string(number, digits):
    if number is None:
        return None
    with localcontext() as context:
        context.prec = max(40, number.adjusted() + digits + 3)
        rounded = number.quantize(Decimal(10) ** -digits, rounding=ROUND_HALF_UP)
    return format(rounded, 'f')


def ratio_percent(cell):
    number = decimal(cell)
    return None if number is None else number * 100


def percent_format(cell, formats):
    return cell[2] in {'9', '10'} or '%' in re.sub(r'"[^"]*"|\\.', '', formats.get(cell[2], ''))


def weighted_percent(cell, formats):
    return ratio_percent(cell) if percent_format(cell, formats) else decimal(cell)


def quantity(cell, formats):
    number = decimal(cell)
    format_text = re.sub(r'"[^"]*"|\\.', '', formats.get(cell[2], ''))
    if cell[2] in {'14', '15', '16', '17', '18', '19', '20', '21', '22', '45', '46', '47'} or re.search(r'[ydhs]', format_text, re.I):
        return None
    if number is None or not 0 <= number < Decimal('100000000000'):
        return None
    return numeric_string(number, 4)


def person_key(name):
    return ' '.join(name.casefold().replace('ё', 'е').split())


def at(row, column):
    return row.get(column, EMPTY)


def overview(rows):
    quarter = re.fullmatch(r'Q([1-4]) (\d{4})', text(at(rows.get(3, {}), 10)))
    if (not quarter or [text(at(rows.get(4, {}), index)) for index in (2, 3, 4)]
            != ['Department', 'Name', 'Position']):
        raise ValueError('The Overview sheet does not match the ESTEO workbook layout.')
    number, year = quarter.groups()
    months = [f'{year}-{(int(number)-1)*3+offset:02d}' for offset in (1, 2, 3)]
    employees = []
    for row_number, row in rows.items():
        if row_number < 7:
            continue
        department, full_name, position = [text(at(row, index)) for index in (2, 3, 4)]
        if not (full_name and department):
            continue
        display = decimal(at(row, 1))
        employees.append({
            'source_row': row_number, 'display_no': int(display) if display is not None else None,
            'full_name': full_name, 'position': position or None, 'department': department,
            'director': department.casefold() == 'directors',
            'monthly_kpi_pct': [numeric_string(ratio_percent(at(row, index)), 2) for index in (6, 7, 8)],
            **{key: numeric_string(ratio_percent(at(row, index)), 2) for key, index in (
                ('bonus_base_pct', 10), ('quarter_kpi_pct', 11), ('accrued_bonus_pct', 12),
                ('coefficient_pct', 14), ('final_bonus_pct', 16), ('bonus_to_base_pct', 18),
            )},
        })
    return f'{year}-Q{number}', months, employees


def monthly_task(row, row_number, month, offset, formats):
    cells = [at(row, offset + index) for index in range(8)]
    title, description = (text(cell) for cell in cells[:2])
    if title in {'0', '-', '—'}:
        title = ''
    if description in {'0', '-', '—'}:
        description = ''
    if not (title or description):
        return None

    target, weight, fact, result, contribution, comment = cells[2:]
    weight_pct = weighted_percent(weight, formats)
    completion_pct = ratio_percent(result)
    contribution_pct = weighted_percent(contribution, formats)
    value_target, value_fact = quantity(target, formats), quantity(fact, formats)
    calculation_kind = 'source-result'
    if result[3] and re.search(r'\b(?:IF|MIN|MAX)\s*\(', result[3], re.I):
        calculation_kind = 'conditional'
    elif completion_pct is not None and value_target is not None and value_fact is not None and Decimal(value_target) > 0:
        if abs(Decimal(value_fact) / Decimal(value_target) * 100 - completion_pct) < Decimal('0.0001'):
            calculation_kind = 'ratio'
        elif Decimal(value_fact) > 0 and abs(Decimal(value_target) / Decimal(value_fact) * 100 - completion_pct) < Decimal('0.0001'):
            calculation_kind = 'inverse'
    return {
        'row_no': row_number, 'month': month, 'title': (title or description)[:200], 'description': description,
        'title_source': title or None, 'comment': text(comment) or None,
        'weight_pct': numeric_string(weight_pct, 2), 'target_source': target[1] if target[0] != 'e' else None,
        'fact_source': fact[1] if fact[0] != 'e' else None, 'value_target': value_target, 'value_fact': value_fact,
        'completion_pct': numeric_string(completion_pct, 2), 'contribution_pct': numeric_string(contribution_pct, 2),
        'calculation_kind': calculation_kind,
        'flags': [code for code, present in (
            ('MISSING_WEIGHT', weight_pct is None), ('NONPOSITIVE_WEIGHT', weight_pct is not None and weight_pct <= 0),
            ('MISSING_COMPLETION', completion_pct is None), ('MISSING_CONTRIBUTION', contribution_pct is None),
            ('SOURCE_ERROR', any(cell[0] == 'e' for cell in cells)),
            ('TITLE_FROM_DESCRIPTION', not title), ('TITLE_TRUNCATED', len(title or description) > 200),
            ('DESCRIPTION_OVER_LIMIT', len(description) > 4000),
        ) if present],
    }


def quarterly_goal(row, row_number, formats):
    goal = monthly_task(row, row_number, None, 2, formats)
    if goal is None:
        return None
    del goal['month']
    contribution = weighted_percent(at(row, 8), formats)
    goal['contribution_units'] = numeric_string(contribution * 10**12, 0) if contribution is not None else None
    return goal


def employee_blocks(sheet_index, rows, months, formats, quarter=None):
    headers = [number for number, row in rows.items() if text(at(row, 0)).casefold() == 'name'
               and text(at(row, 2)) == 'KPI' and text(at(row, 11)) == 'KPI']
    for index, number in enumerate(headers):
        next_header = headers[index+1] if index+1 < len(headers) else max(rows)+2
        offsets = (11, 20, 29)
        actual_labels = [text(at(rows.get(number-1, {}), offset)) for offset in offsets]
        if (not index or any(actual_labels)) and actual_labels != [month_name[int(month[-2:])] for month in months]:
            raise ValueError('The monthly columns do not match the quarter shown on Overview.')
        title_row = rows.get(number+1, {})
        if text(at(title_row, 0)).casefold() != 'position':
            raise ValueError('An employee block is missing its Position row.')
        block = {
            'sheet_index': sheet_index, 'name_row': number, 'full_name': text(at(rows[number], 1)),
            'position': text(at(title_row, 1)) or None,
            'tasks': [task for row_number in range(number+2, next_header-1) for month, offset in zip(months, offsets)
                      if (task := monthly_task(rows.get(row_number, {}), row_number, month, offset, formats)) is not None],
        }
        if quarter is not None:
            if [text(at(rows[number], index)) for index in (3, 4, 6)] != ['Description', 'Targets', 'Result']:
                raise ValueError('An employee block is missing its quarterly goal columns.')
            if [text(at(title_row, index)) for index in (4, 5, 6, 7, 8)] != [
                'Value', 'Weight', 'Value', '% of Target', 'Target achievement',
            ]:
                raise ValueError('An employee block has unexpected quarterly goal fields.')
            block['quarter_goals'] = [
                goal for row_number in range(number+2, next_header-1)
                if (goal := quarterly_goal(rows.get(row_number, {}), row_number, formats)) is not None
            ]
        yield block


def extract(path, *, include_quarter_goals=False):
    if path.stat().st_size > MAX_PART:
        raise ValueError('Workbook file exceeds the size limit.')
    workbook = path.read_bytes()
    with ZipFile(BytesIO(workbook)) as archive:
        formats = {item.get('numFmtId'): item.get('formatCode', '')
                   for item in nodes(xml(archive, 'xl/styles.xml').find(f'{MAIN}numFmts'), 'numFmt')}
        sheets = list(workbook_rows(archive))
    quarter, months, roster = overview(next(rows for _, name, rows in sheets if name == 'Overview'))
    blocks = [block for index, name, rows in sheets if name != 'Overview'
              for block in employee_blocks(index, rows, months, formats, quarter if include_quarter_goals else None)]
    directory = {}
    for employee in roster:
        directory.setdefault(person_key(employee['full_name']), []).append(employee['source_row'])
    duplicates = Counter(person_key(block['full_name']) for block in blocks)
    substantive = Counter(person_key(block['full_name']) for block in blocks if block['tasks'])
    for block in blocks:
        key = person_key(block['full_name'])
        matches = directory.get(key, [])
        duplicate = duplicates[key] > 1
        resolved_duplicate = duplicate and substantive[key] == 1 and len(matches) == 1
        confirmed = len(matches) == 1 and (not duplicate or resolved_duplicate and bool(block['tasks']))
        block['duplicate'] = duplicate
        block['duplicate_resolution'] = 'sole_substantive_block' if resolved_duplicate else None
        block['matched_source_row'] = matches[0] if confirmed else None
        block['match_state'] = ('exact' if confirmed else 'duplicate_empty' if resolved_duplicate
                                else 'duplicate' if duplicate or len(matches) > 1 else 'unmatched')
        block['candidate_source_rows'] = matches or [rows[0] for name, rows in directory.items()
            if key and SequenceMatcher(None, key, name).ratio() >= 0.94]
    eligible = [task for block in blocks if block['match_state'] == 'exact' for task in block['tasks']]
    matched_rows = {block['matched_source_row'] for block in blocks if block['match_state'] == 'exact'}
    summary = {
        'employees': len(roster), 'departments': len({employee['department'] for employee in roster}),
        'director_titles': sum(employee['director'] for employee in roster),
        'block_states': dict(Counter(block['match_state'] for block in blocks)),
        'overview_without_confirmed_block': sum(employee['source_row'] not in matched_rows for employee in roster),
        'positive_weight_rows_by_month': dict(Counter(task['month'] for task in eligible if Decimal(task['weight_pct'] or '0') > 0)),
        'flags': dict(Counter(flag for task in eligible for flag in task['flags'])),
        'calculation_kinds': dict(Counter(task['calculation_kind'] for task in eligible)),
    }
    if include_quarter_goals:
        summary['quarter_goal_rows'] = sum(len(block['quarter_goals']) for block in blocks)
    return {'format': 'esteo-hr-kpi-cache-v1', 'source_sha256': sha256(workbook).hexdigest(),
            'brand_code': 'ESTEO', 'period': quarter, 'months': months, 'employees': roster, 'blocks': blocks, 'summary': summary}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, help='ESTEO source workbook')
    parser.add_argument('output', type=Path, help='New local JSON file containing confidential extracted HR data')
    parser.add_argument('--quarter-goals', action='store_true', help='Include the individual quarterly goal blocks')
    args = parser.parse_args()
    result = extract(args.source, include_quarter_goals=args.quarter_goals)
    with args.output.open('x', encoding='utf-8') as output:
        json.dump(result, output, ensure_ascii=False, indent=2, allow_nan=False)
        output.write('\n')
    print(json.dumps({'period': result['period'], **result['summary']}, ensure_ascii=False))


if __name__ == '__main__':
    main()
