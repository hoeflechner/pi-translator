#!/usr/bin/env python3
"""Harvest REAL messages from the local pi session store into a translator corpus.

The A/B rig ran on ten hand-written cases until 2026-12-14, and the falsification gate
ran on a soak of them. Hand-written cases test what the author thought of. This reads the
session store the agent actually worked in and turns it into the two artefacts the rig
eats, with every name traceable to the session it came from:

  corpus/real-cases.json    -> scripts/ab-translators.mjs  (prompt + expect + fingerprint)
  corpus/real-drafts.jsonl  -> the real worker answer of that turn, as the reference text
                               a delivered translation must not lose content against

There is no `out` here on purpose: the extension logs nothing unless `log` is configured,
and the only honest delivered text is one produced by a run — the A/B pass over these
cases is what creates the audit rows the gate measures.

Nothing is written that a secret pattern survives in. The session store contains internal
hostnames, absolute paths, ticket ids and (measured 2026-12-14, 6 of 2622 messages)
credential-shaped text; the redactor below replaces the first four classes and DROPS a
message that looks like a credential. `--check` re-reads the output and fails the run if
any pattern survives — run it before any corpus file is ever handed to anyone, and note
that this repo is public: keep corpus/ out of git unless a human has read the lines.

  python3 scripts/harvest-cases.py                      # harvest everything
  python3 scripts/harvest-cases.py --min-chars 40 --max-chars 900
  python3 scripts/harvest-cases.py --project git/polarion-mcp --limit 40
  python3 scripts/harvest-cases.py --check              # audit the files on disk
"""
import argparse, glob, hashlib, io, json, os, re, sys

WORD = re.compile(r"[a-zäöüßàâãåæçèéêëìíîïðñòôõøùûüÿàá0-9]{1,30}", re.UNICODE)
# Two hits and a margin, same discipline as the gate's offline judge: one shared word
# ("de", "un") must not name a language. English matters as much as German here — a
# corpus without English-owed turns cannot tell "the polisher was lazy" from "the reader
# reads English", which is the mistake M7 made on 2026-12-14.
MARKERS = {
    "German": ["und", "ist", "der", "die", "das", "nicht", "mit", "auf", "wenn", "sie", "ein", "eine", "für", "werden", "aber", "warum", "wie", "was", "den", "dem", "dann", "kann", "mal"],
    "English": ["the", "and", "of", "to", "is", "in", "you", "it", "that", "for", "with", "are", "not", "this", "your", "why", "how", "what", "can", "should", "would"],
}
DROP = re.compile(
    r"(?i)bearer\s+[a-z0-9._\-]{12,}|api[_-]?key\s*[:=]\s*\S{8,}|password\s*[:=]\s*\S+"
    r"|token\s*[:=]\s*[A-Za-z0-9_\-]{16,}|private[_ -]?key|BEGIN [A-Z ]*PRIVATE KEY"
    r"|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}"
)
# Harness-injected text is not something a human typed: it would teach the translator to
# deliver boilerplate it never has to deliver.
NOT_HUMAN = re.compile(r"(?i)<system-reminder>|<summary>|<read-files>|<modified-files>|delegation_result|^\s*(ja|ok|okay|yes|no|danke|super|gut|weiter|continue|thanks)\s*[.!]*$", re.MULTILINE)
# A pasted log or traceback is not a question anyone asked the translator to polish; the
# first corpus run (2026-12-14) happily shipped one beginning "Model: gpt-6-astra / Error:
# {json}" as an English case. shortcut: paste-shaped turns are dropped rather than trimmed
# to their first sentence — upgrade if pasted-log turns ever become a case class of their own.
NOT_A_QUESTION = re.compile(r"(?i)^\s*(model:|error:|traceback \(most recent call last\)|\{\"|<\?xml)|^\s*at \w+[.\w]*\(|^\s{4,}\S", re.MULTILINE)
# Turns that exercise the harness itself (the rig's own probe sessions live in the same
# store) would teach the corpus to test delegation plumbing instead of a question a human asked.
RIG_SELFTEST = re.compile(r"(?i)\byield_to_caller\b|delegate (?:the task|to \w+ exactly)|the echo agent|\bpi-translator\b|ab-translators|scripts/ab-")
CODE_BLOCK = re.compile(r"```")
SUBS = [
    (re.compile(r"(?i)\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}\b"), "<email>"),
    (re.compile(r"(?i)https?://\S+"), "<url>"),
    (re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b"), "<ip>"),
    (re.compile(r"(?i)\b(?:buk|byk|bxt|byo|byj|cdm|buq|idl)-\d{2,6}\b"), "<ticket>"),
    (re.compile(r"(?i)\b[\w.-]+\.(?:siemens\.\w+|siemens\.net)\b|code\.siemens\.com|\baccess\.sharc[\w.-]*|\bsiv\d{5,}\b|\bzaus\b|\bcvat\b"), "<host>"),
    (re.compile(r"\b[A-Za-z]:[\\/][\w.\-\\/@]{2,}"), "<path>"),
    (re.compile(r"/(?:home|mnt|media|var|opt|usr)/[\w.\-/@]{2,}"), "<path>"),
]


def judge(text):
    words = set(WORD.findall((text or "").lower()))
    hits = {k: sum(1 for m in v if m in words) for k, v in MARKERS.items()}
    if hits["German"] == hits["English"]:
        return None
    return "German" if hits["German"] > hits["English"] else "English"


def fingerprint(text):
    """A content handle for scripts/quote-check.mjs and ab-report.py: sequence attribution
    breaks as soon as one row is dropped, so rows are matched by what they contain."""
    words = [w for w in WORD.findall((text or "").lower()) if len(w) >= 5 and not w.isdigit()]
    return max(words, key=lambda w: (len(w), w)) if words else None


def redact(text):
    if DROP.search(text):
        return None
    for rx, rep in SUBS:
        text = rx.sub(rep, text)
    return text


def _strings(obj):
    if isinstance(obj, str):
        yield obj
    elif isinstance(obj, dict):
        for v in obj.values():
            yield from _strings(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from _strings(v)


def audit(path):
    r"""Fail if anything the redactor was supposed to remove survived into a file.

    Scans the DECODED strings, because those are the strings that get shipped. Scanning the
    file's bytes was wrong in both directions (measured 2026-12-14): `password=xxx` followed
    by an escaped newline satisfied `\S+` in the decoded text but not in the bytes, while a
    literal backslash-n in a shell example read as a Windows drive path and raised a false
    alarm against something no reader would ever see."""
    bad = []
    with io.open(path, encoding="utf-8") as fh:
        values = [json.loads(l) for l in fh if l.strip()] if path.endswith(".jsonl") else [json.load(fh)]
    named = [("credential", DROP), ("email", SUBS[0][0]), ("url", SUBS[1][0]), ("ip", SUBS[2][0]),
             ("ticket", SUBS[3][0]), ("internal host", SUBS[4][0]), ("path", SUBS[5][0]), ("path", SUBS[6][0])]
    for v in _strings(values):
        for name, rx in named:
            m = rx.search(v)
            if m:
                bad.append(f"{path}: {name} survived: {m.group(0)[:60]!r}")
    return bad


def read_turns(path):
    """Yield (user_text, last_assistant_text_before_next_user) from one session file."""
    q, a = [], []
    with io.open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if '"role"' not in line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            m = d.get("message") if isinstance(d.get("message"), dict) else None
            if not m:
                continue
            c = m.get("content")
            if isinstance(c, list):
                c = " ".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text")
            if not isinstance(c, str) or not c.strip():
                continue
            if m.get("role") == "user":
                if q:
                    yield q, a
                q, a = c.strip(), ""
            elif m.get("role") == "assistant" and q:
                a = c.strip()  # the LAST assistant text of the turn = what the reader got
        if q:
            yield q, a


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sessions", default=os.path.expanduser("~/.pi/agent/sessions"))
    ap.add_argument("--out", default="corpus")
    ap.add_argument("--project", help="substring filter on the project directory name")
    ap.add_argument("--min-chars", type=int, default=60)
    ap.add_argument("--max-chars", type=int, default=1200, help="longer turns are pasted logs, not questions")
    ap.add_argument("--limit", type=int, default=0, help="cap per language, 0 = no cap")
    ap.add_argument("--check", action="store_true", help="only audit the files already on disk")
    args = ap.parse_args()

    if args.check:
        bad = []
        for f in ("real-cases.json", "real-drafts.jsonl"):
            p = os.path.join(args.out, f)
            if os.path.exists(p):
                bad += audit(p)
        for b in bad:
            print(b)
        print("check: FAIL" if bad else f"check: clean — no secret-shaped text in {args.out}/")
        sys.exit(1 if bad else 0)

    files = sorted(glob.glob(os.path.join(args.sessions, "*", "*.jsonl")))
    if args.project:
        files = [f for f in files if args.project in f.replace("\\", "/")]
    seen, cases, drafts, kept = set(), [], [], {"German": 0, "English": 0}
    dropped = {"short": 0, "harness": 0, "dup": 0, "secret": 0, "long": 0, "nolang": 0, "cap": 0}
    for path in files:
        # the project dir name is a filesystem path — hash it, so grouping survives without
        # putting the machine's directory layout into a corpus that may be shared
        origin = hashlib.sha1(path.encode()).hexdigest()[:8]
        for user, draft in read_turns(path):
            if len(user) < args.min_chars:
                dropped["short"] += 1
                continue
            if len(user) > args.max_chars:
                dropped["long"] += 1
                continue
            if NOT_HUMAN.search(user) or NOT_A_QUESTION.search(user) or CODE_BLOCK.search(user) or RIG_SELFTEST.search(user):
                dropped["harness"] += 1
                continue
            lang = judge(user)
            if not lang:
                dropped["nolang"] += 1
                continue
            if args.limit and kept[lang] >= args.limit:
                dropped["cap"] += 1
                continue
            key = re.sub(r"\W+", "", user.lower())[:400]
            if key in seen:
                dropped["dup"] += 1
                continue
            q, d = redact(user), redact(draft) if draft else None
            if q is None or (draft and d is None):
                dropped["secret"] += 1
                continue
            seen.add(key)
            kept[lang] += 1
            name = f"{lang.lower()}-{origin}-{kept[lang]:03d}"
            cases.append({"name": name, "prompt": q, "expect": lang,
                          "fingerprint": fingerprint(q), "source": f"session:{origin}"})
            drafts.append({"name": name, "q": q, "draft": d, "expect": lang, "source": f"session:{origin}"})

    # --limit takes a spread, not the first projects alphabetically: the same hash order
    # every run, so a re-run of the same command reproduces the same corpus.
    if args.limit:
        order = {r["name"]: hashlib.sha1(r["name"].encode()).hexdigest() for r in cases}
        pairs = sorted(zip(cases, drafts), key=lambda cd: order[cd[0]["name"]])
        per, caps = [], {"German": 0, "English": 0}
        for c, dr in pairs:
            if caps[c["expect"]] < args.limit:
                caps[c["expect"]] += 1
                per.append((c, dr))
        cases, drafts = [c for c, _ in per], [d for _, d in per]
        kept = caps

    os.makedirs(args.out, exist_ok=True)
    ci = os.path.join(args.out, "real-cases.json")
    di = os.path.join(args.out, "real-drafts.jsonl")
    with io.open(ci, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(cases, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
    with io.open(di, "w", encoding="utf-8", newline="\n") as fh:
        for r in drafts:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    bad = audit(ci) + audit(di)
    for b in bad:
        print(b)
    print(f"sessions={len(files)} cases={len(cases)} (German={kept['German']} English={kept['English']}) dropped={dropped}")
    print(f"wrote {ci} and {di}")
    if bad:
        print("check: FAIL — a pattern survived, nothing leaves this machine in this state")
        sys.exit(1)
    print("check: clean")


main()
