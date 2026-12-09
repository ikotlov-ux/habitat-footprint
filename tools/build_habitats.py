#!/usr/bin/env python3
"""Build habitats.js for Habitat/Footprint from data/habitat_db.xlsx.

Usage:  python tools/build_habitats.py [data/habitat_db.xlsx] [habitats.js]
Requires: openpyxl (pip install openpyxl)

Workbook layout (see the README sheet inside the workbook):
  regions    : region_id, name_ru, name_zh, name_en, country, lon_min, lat_min, lon_max, lat_max, note
  categories : cat_id, name_ru, definition_ru, name_zh
  classes    : class_id, cat_id, name_ru, name_zh
  habitats   : row 1 = region name_ru merged over a block of 6 columns; row 2 = attribute labels;
               rows 3+ : class rows (cat_id, class_id filled) and type sub-rows (type_no filled, class_id empty).
               Block columns, in order: name_ru, name_zh, area_ha, share_pct, community, source.
  animals    : animal_id, group_ru, group_zh, name_ru, name_zh, name_lat, name_en, regions, order, note
  sign_activities : activity_id, name_ru, name_zh, order
  sign_age   : age_id, name_ru, name_zh, short_ru, short_zh
  sign_count_ranges : range_id, label, count_min, count_max, order
"""
import datetime
import json
import re
import sys
from pathlib import Path

import openpyxl

FIXED_COLS = 6                      # cat_id, category, class_id, class, type_no, status
ATTRS = ['name_ru', 'name_zh', 'area_ha', 'share_pct', 'community', 'source']


def clean(v):
    if v is None:
        return ''
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return re.sub(r'\s+', ' ', str(v)).strip()


def num(v):
    if v is None or v == '':
        return None
    try:
        return float(str(v).replace(',', '.').replace(' ', ''))
    except ValueError:
        return None


def sheet_rows(ws):
    return [list(r) for r in ws.iter_rows(values_only=True)]


def main(src='data/habitat_db.xlsx', dst='habitats.js'):
    wb = openpyxl.load_workbook(src, data_only=True)
    errors = []

    regions = []
    for r in sheet_rows(wb['regions'])[1:]:
        if not r or not clean(r[0]):
            continue
        rid = clean(r[0])
        if not re.fullmatch(r'[A-Za-z0-9_\-]+', rid):
            errors.append(f'regions: region_id "{rid}" must be Latin letters/digits/underscore')
        regions.append({
            'id': rid, 'ru': clean(r[1]), 'zh': clean(r[2]), 'en': clean(r[3]), 'country': clean(r[4]),
            'bbox': [num(r[5]), num(r[6]), num(r[7]), num(r[8])], 'note': clean(r[9]) if len(r) > 9 else ''
        })
    by_name = {rg['ru']: rg['id'] for rg in regions}

    categories = []
    for r in sheet_rows(wb['categories'])[1:]:
        if r and r[0] is not None:
            categories.append({'id': int(r[0]), 'ru': clean(r[1]), 'def_ru': clean(r[2]), 'zh': clean(r[3])})

    classes = []
    for r in sheet_rows(wb['classes'])[1:]:
        if r and r[0] is not None:
            classes.append({'id': int(r[0]), 'cat': int(r[1]), 'ru': clean(r[2]), 'zh': clean(r[3])})
    class_ids = {c['id'] for c in classes}

    ws = wb['habitats']
    rows = sheet_rows(ws)
    header = rows[0]
    blocks = []                      # (region_id, first_col_index)
    for ci in range(FIXED_COLS, len(header)):
        name = clean(header[ci])
        if name:
            if name not in by_name:
                errors.append(f'habitats: region header "{name}" (column {ci + 1}) not found in sheet regions (name_ru)')
                continue
            blocks.append((by_name[name], ci))

    habitats = []
    cur_class = None
    for ri, r in enumerate(rows[2:], start=3):
        if not any(v is not None and clean(v) != '' for v in r):
            continue
        if r[2] is not None and clean(r[2]) != '':
            cur_class = int(r[2])
            if cur_class not in class_ids:
                errors.append(f'habitats row {ri}: class_id {cur_class} not in sheet classes')
            type_no = None
        else:
            type_no = int(num(r[4])) if num(r[4]) is not None else None
            if cur_class is None:
                errors.append(f'habitats row {ri}: type sub-row before any class row')
                continue
            if type_no is None:
                errors.append(f'habitats row {ri}: sub-row without class_id and without type_no')
                continue
        for rid, c0 in blocks:
            cells = r[c0:c0 + len(ATTRS)] + [None] * (len(ATTRS) - len(r[c0:c0 + len(ATTRS)]))
            rec = dict(zip(ATTRS, cells))
            if all(clean(v) == '' for v in cells):
                continue
            if type_no is not None and clean(rec['name_ru']) == '':
                errors.append(f'habitats row {ri}, region {rid}: type sub-row needs "name_ru"')
                continue
            habitats.append({
                'region': rid, 'class': cur_class, 'type': type_no,
                'ru': clean(rec['name_ru']), 'zh': clean(rec['name_zh']),
                'area_ha': num(rec['area_ha']), 'share_pct': num(rec['share_pct']),
                'community': clean(rec['community']), 'source': clean(rec['source'])
            })

    animals, activities, ages, ranges = [], [], [], []
    if 'animals' in wb.sheetnames:
        seen = set()
        for ri, r in enumerate(sheet_rows(wb['animals'])[1:], start=2):
            if not r or r[0] is None or clean(r[0]) == '':
                continue
            aid = int(num(r[0]))
            if aid in seen:
                errors.append(f'animals row {ri}: duplicate animal_id {aid}')
            seen.add(aid)
            if not clean(r[3]):
                errors.append(f'animals row {ri}: name_ru is empty')
            regs = clean(r[7])
            animals.append({'id': aid, 'g_ru': clean(r[1]), 'g_zh': clean(r[2]), 'ru': clean(r[3]), 'zh': clean(r[4]),
                            'lat': clean(r[5]), 'en': clean(r[6]),
                            'regions': [] if regs in ('', 'все', 'all') else [x.strip() for x in regs.split(';') if x.strip()],
                            'order': int(num(r[8])) if num(r[8]) is not None else 999})
    if 'sign_activities' in wb.sheetnames:
        for r in sheet_rows(wb['sign_activities'])[1:]:
            if r and r[0] is not None and clean(r[0]) != '':
                activities.append({'id': int(num(r[0])), 'ru': clean(r[1]), 'zh': clean(r[2]), 'order': int(num(r[3])) if num(r[3]) is not None else 999})
    if 'sign_age' in wb.sheetnames:
        for r in sheet_rows(wb['sign_age'])[1:]:
            if r and r[0] is not None and clean(r[0]) != '':
                ages.append({'id': int(num(r[0])), 'ru': clean(r[1]), 'zh': clean(r[2]), 's_ru': clean(r[3]) or clean(r[1]), 's_zh': clean(r[4]) or clean(r[2])})
    if 'sign_count_ranges' in wb.sheetnames:
        for ri, r in enumerate(sheet_rows(wb['sign_count_ranges'])[1:], start=2):
            if r and r[0] is not None and clean(r[0]) != '':
                lo, hi = num(r[2]), num(r[3])
                if lo is None or hi is None or lo > hi:
                    errors.append(f'sign_count_ranges row {ri}: count_min/count_max must be numbers, min <= max')
                    continue
                ranges.append({'id': int(num(r[0])), 'label': clean(r[1]), 'min': int(lo), 'max': int(hi), 'order': int(num(r[4])) if len(r) > 4 and num(r[4]) is not None else 999})
    for lst in (animals, activities, ranges):
        lst.sort(key=lambda x: (x['order'], x['id']))

    if errors:
        print('ERRORS:\n  ' + '\n  '.join(errors), file=sys.stderr)
        sys.exit(1)

    db = {'generated': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'regions': regions, 'categories': categories, 'classes': classes, 'habitats': habitats,
          'animals': animals, 'sign_activities': activities, 'sign_age': ages, 'sign_count_ranges': ranges}
    out = ('// Generated by tools/build_habitats.py from data/habitat_db.xlsx — do not edit by hand.\n'
           'window.HABITAT_DB = ' + json.dumps(db, ensure_ascii=False, separators=(',', ':')) + ';\n')
    Path(dst).write_text(out, encoding='utf-8')
    print(f'{dst}: {len(regions)} regions, {len(categories)} categories, {len(classes)} classes, {len(habitats)} habitat records, {len(animals)} animals, {len(activities)} activities, {len(ages)} age classes, {len(ranges)} count ranges')


if __name__ == '__main__':
    main(*sys.argv[1:3])
