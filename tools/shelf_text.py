"""Plain text from the shelf repositories' chapter markup, shared by the hub's index builders."""
import html
import re
import unicodedata

TAG = re.compile(r'<[^>]+>')
SCRIPT = re.compile(r'<(sub|sup)\b[^>]*>(.*?)</\1>', re.I | re.S)
TEX = re.compile(r'\\\((.*?)\\\)', re.S)
TEX_SCRIPT = re.compile(r'([_^])(?:\{([^{}]*)\}|(\\[A-Za-z]+|[^\s\\{}]))')
RAISED = str.maketrans('0123456789+-−ni', '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻ⁿⁱ')
LOWERED = str.maketrans('0123456789+-−', '₀₁₂₃₄₅₆₇₈₉₊₋₋')


def script(kind, text):
    """Unicode has every raised and lowered digit but not every letter: 10¹⁶ and I₀, but Vth and e^iθ."""
    text = text.strip()
    if kind in ('_', 'sub'):
        return text.translate(LOWERED)
    return text.translate(RAISED) if set(text) <= set(map(chr, RAISED)) else '^' + text


def tex(source):
    """Read the short formulas used in headings; the pages that show these titles do not load KaTeX."""
    source = re.sub(r'\\overline\s*\{([^{}]*)\}', lambda m: m.group(1) + '\N{COMBINING MACRON}', source)

    def command(match):
        name = match.group(1)
        size = 'CAPITAL' if name[0].isupper() else 'SMALL'
        try:
            return unicodedata.lookup(f'GREEK {size} LETTER {name.upper()}')
        except KeyError:
            return ''

    source = re.sub(r'\\([A-Za-z]+)\s*', command, source)
    source = TEX_SCRIPT.sub(lambda m: script(m.group(1), m.group(2) if m.group(2) is not None else m.group(3)), source)
    return re.sub(r'[{}\\]', '', source)


def clean(markup):
    """One line of plain text: formulas and sub/superscripts readable, other tags dropped."""
    text = SCRIPT.sub(lambda m: script(m.group(1).lower(), TAG.sub('', m.group(2))), markup)
    text = TEX.sub(lambda m: tex(m.group(1)), text)
    return ' '.join(html.unescape(TAG.sub(' ', text)).split())
