#!/usr/bin/env python3
"""Build data/search.json, the chapter and term index behind the search box.

Reads every published book in the sibling shelf checkouts: chapter titles, the head term each
chapter defines, and the glossary. Run it when chapters or glossaries change.
With --check it exits 1 when the committed index is out of date.

Each book ID maps to its chapters in reading order, one per line so diffs stay small:
[page name, number, title, "Korean~English~abbreviation|..."]. Appendices are lettered.
"""
import argparse
import json
import re
import sys
from pathlib import Path

from shelf_text import clean

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'data/search.json'
# 서가마다 용어집을 두는 곳이 다르다. 파일이 없는 책은 용어집 페이지에서 읽는다.
GLOSSARY_FILES = ('js/glossary-data.js', 'glossary-data.js', 'js/terms.js')
GLOSSARY_ROW = re.compile(r'\{\s*"ko"\s*:')
GLOSSARY_ITEM = re.compile(r'<div class="gl-item"[^>]*>\s*<h4>(.*?)</h4>(.*?)</div>', re.S)
ENGLISH = re.compile(r'<span class="en">(.*?)</span>', re.S)
CHAPTER_LINK = re.compile(r'<a class="ch" href="([^"#]+)\.html')
HEADING = re.compile(r'<h1\b[^>]*>(.*?)</h1>', re.I | re.S)
EYEBROW = re.compile(r'<div class="eyebrow">(.*?)</div>', re.S)
NUMBER = re.compile(r'(?:Chapter\s+0*(\d+)|Appendix\s+([A-Z]))')
DEFINITION = re.compile(r'<p class="definition">\s*<dfn>(.*?)</dfn>\s*(?:<span class="en">\((.*?)\)</span>)?', re.S)
# V_th는 Vth로 읽히게 하고, io_uring처럼 이름의 일부인 밑줄은 남긴다.
SUBSCRIPT = re.compile(r'(?<![A-Za-z_])([^\W\d_])_\{?([^\s{}_,/–]+)\}?')


def plain(text):
    """Drop code marks and the two separators this index uses."""
    text = SUBSCRIPT.sub(r'\1\2', clean(text).replace('`', ''))
    return text.replace('~', '–').replace('|', '/').strip()


def glossary(root):
    """Yield (Korean, English, abbreviation, page name) for every glossary entry."""
    for name in GLOSSARY_FILES:
        path = root / name
        if path.is_file():
            for line in path.read_text(encoding='utf-8').splitlines():
                line = line.strip().rstrip(',')
                if GLOSSARY_ROW.match(line):
                    entry = json.loads(line)
                    chapters = entry.get('chapters') or ['glossary']
                    yield entry['ko'], entry.get('en') or '', entry.get('abbr') or '', chapters[0].split('#')[0]
            return
    path = root / 'chapters/glossary.html'
    if path.is_file():
        for heading, body in GLOSSARY_ITEM.findall(path.read_text(encoding='utf-8')):
            english = ENGLISH.search(heading)
            link = CHAPTER_LINK.search(body)
            yield ENGLISH.sub('', heading), english.group(1) if english else '', '', link.group(1) if link else 'glossary'


def read_book(book):
    root = ROOT.parent / book.get('checkout', book['id'])
    if not (root / 'chapters').is_dir():
        raise FileNotFoundError(f'Book checkout is required: {root}')
    chapters = {}
    for path in sorted((root / 'chapters').glob('*.html')):
        source = path.read_text(encoding='utf-8')
        heading = HEADING.search(source)
        if not heading:
            continue
        eyebrow = EYEBROW.search(source)
        number = NUMBER.search(clean(eyebrow.group(1))) if eyebrow else None
        label = (number.group(1) or number.group(2)) if number else ''
        chapters[path.stem] = dict(number=label, title=plain(heading.group(1)), terms={})
        definition = DEFINITION.search(source)
        if definition:
            chapters[path.stem]['define'] = (definition.group(1), definition.group(2) or '')
    if not chapters:
        raise ValueError(f'No chapters found: {root}')

    seen = set()
    for korean, english, abbreviation, page in glossary(root):
        if page not in chapters:
            print(f'warning: {book["id"]} glossary points to a missing chapter: {korean} -> {page}', file=sys.stderr)
            continue
        name = plain(korean)
        chapters[page]['terms'].setdefault(name, '~'.join([name, plain(english), plain(abbreviation)]).rstrip('~'))
        seen.add(name)
    if not seen:
        raise ValueError(f'No glossary found: {root}')
    for chapter in chapters.values():
        if 'define' in chapter:
            name, english = map(plain, chapter['define'])
            if name not in seen and name != chapter['title']:
                chapter['terms'].setdefault(name, f'{name}~{english}'.rstrip('~'))

    def order(item):
        page, number = item[0], item[1]['number']
        return (0, int(number), page) if number.isdigit() else (1 if number else 2, 0, number + page)

    return [[page, c['number'], c['title'], '|'.join(c['terms'].values())]
            for page, c in sorted(chapters.items(), key=order) if page != 'glossary' or c['terms']]


def build():
    books = json.loads((ROOT / 'data/books.json').read_text(encoding='utf-8'))['books']
    return {book['id']: read_book(book) for book in books if book['status'] == 'published'}


def dump(index):
    row = lambda chapter: json.dumps(chapter, ensure_ascii=False, separators=(',', ':'))
    books = ',\n'.join(f'{json.dumps(book_id)}:[\n' + ',\n'.join(map(row, chapters)) + '\n]'
                       for book_id, chapters in index.items())
    return '{"schemaVersion":1,"books":{\n' + books + '\n}}\n'


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--check', action='store_true', help='exit 1 when data/search.json is out of date')
    args = parser.parse_args()
    index = build()
    output = dump(index)
    if args.check:
        if not OUTPUT.is_file() or OUTPUT.read_text(encoding='utf-8') != output:
            sys.exit('data/search.json is out of date: run python3 tools/build-search.py')
    else:
        OUTPUT.write_text(output, encoding='utf-8')
        chapters = [chapter for book in index.values() for chapter in book]
        print(f'Indexed {sum(len(c[3].split("|")) for c in chapters if c[3])} terms in '
              f'{len(chapters)} chapters of {len(index)} books')
