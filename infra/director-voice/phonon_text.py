"""Turn Director text into words Phonon says clearly. Nothing here is logged."""

import re

MONTHS = "January February March April May June July August September October November December".split()
SHORT_MONTH = re.compile(r"\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\b\.?(?=\s+\d)")
# 3/4 is often a fraction. A date needs a year or a word like "on" before it, and "by 3/4" stays
# a fraction because only a day past the 12th makes "by" or "for" clear.
SLASH_DATE = re.compile(
    r"\b(?P<lead>(?:on|since|until|before|after|due|by|from|for)\s+)?"
    r"(?P<m>1[0-2]|0?[1-9])/(?P<d>3[01]|[12]\d|0?[1-9])(?:/(?P<y>20\d\d|\d\d))?(?![\d/])",
    re.I,
)
COMMIT = re.compile(r"\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b")
LINK = re.compile(r"\[([^\]]+)\]\([^)\s]+\)")
URL = re.compile(r"https?://(?:www\.)?([^\s/)]+)[^\s)]*")


def _ordinal(day: int) -> str:
    suffix = "th" if 10 <= day % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(day % 10, "th")
    return f"{day}{suffix}"


def _slash_date(match: re.Match) -> str:
    lead = (match["lead"] or "").strip().lower()
    if not match["y"] and (not lead or (lead in ("by", "from", "for") and int(match["d"]) <= 12)):
        return match[0]
    spoken = f"{match['lead'] or ''}{MONTHS[int(match['m']) - 1]} {_ordinal(int(match['d']))}"
    year = match["y"]
    return f"{spoken}, {year if len(year) == 4 else '20' + year}" if year else spoken


def spoken(text: str) -> str:
    text = LINK.sub(r"\1", text)
    text = URL.sub(r"\1", text)
    text = re.sub(r"(?m)^\s*(?:#{1,6}|[-*•]|\d+\.)\s+", "", text)
    text = re.sub(r"\*\*|__|`", "", text)
    text = SHORT_MONTH.sub(lambda m: next(x for x in MONTHS if x.startswith(m[1][:3])), text)
    text = SLASH_DATE.sub(_slash_date, text)
    text = re.sub(r"\b(PRs?|[Pp]ull [Rr]equests?|[Ii]ssues?) #(?=\d)", r"\1 ", text)
    text = COMMIT.sub(lambda m: " ".join(m[0][:4].upper()), text)
    # It reads the x of "1.5x" as a word of its own.
    text = re.sub(r"\b(?!1x)(\d+(?:\.\d+)?)x\b", r"\1 times", text)
    # At the start of a sentence this voice says "three" like "free". The digit comes out clearly.
    text = re.sub(r"(?<![\w-])[Tt]hree(?![\w-])", "3", text)
    text = re.sub(r"[\U0001F000-\U0001FFFF\u2600-\u27BF\uFE0F\u200D]", "", text)
    return re.sub(r"\s+", " ", text).strip()
