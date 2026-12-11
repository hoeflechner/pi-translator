#!/usr/bin/env python3
"""Grade A/B translator runs against the corpus. Read-only; exit 1 on a defect.

    node scripts/ab-translators.mjs ./pi-translator.ts run5 cases.json \
        qwen=gpustack/qwen3.8-flash-next gemma=gpustack/gemma-4-26b-a4b-it
    python3 scripts/ab-report.py --out-dir run5 --arms qwen,gemma [--proxy run5/proxy.jsonl]

Rows are attributed **by sequence**: the harness sends the corpus in a known order,
so the n-th model call is the n-th case. Attributing by content instead — the first
attempt — quietly hid a real defect on 2026-12-11: an arm that answered a German
"ok danke" in English matched none of the German content patterns, and the case
simply disappeared from the report.

Each arm is graded against **its own** worker draft: every arm regenerates the
draft, so comparing one arm's draft against another's output invents defects.
What a delivery must pass:

  delivered     verdict "text" — anything else is a guard rejection or a failure
  translated    not the draft with a few words changed (the working-language
                paraphrase class; audit-gate M7 measures the same thing)
  language      the claimed header and the actual prose match the case's expected
                reader language — skipped when the prose is too short to carry one
  content       every must_contain pattern of the case survives into the output
  du-form       a German delivery never says Sie/Ihre/Ihnen outside a quotation
"""
import argparse, io, json, os, re, statistics, sys

try:
	sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
	pass

DE_WORDS = r"\b(der|die|das|und|ist|sind|ein|eine|nicht|mit|auf|von|für|werden|kann|deine|dich|wird|auch|als|oder|aber|weil|dass|wenn|man)\b"
SIE = r"\b(Sie|Ihre|Ihrer|Ihnen)\b"
# Below this many prose words a delivery carries no judgeable language signal — the
# same limit the extension's own guards document, applied to the report as well.
MIN_PROSE_WORDS = 8


def prose(x):
    """Code out: an answer that is mostly a code block has no prose to carry a
    language, and must not read as untranslated. Mirrors proseOnly in the extension."""
    return re.sub(r"```.*?```|~~~.*?~~~|`[^`]*`", " ", x or "", flags=re.S)


def unquote(t):
    """Drop what the text presents as someone else's words: an answer that discusses
    the Sie form inside quotes is not a delivery that uses it."""
    return re.sub(r"\u201e[^\u201c]*\u201c|\u201c[^\u201d]*\u201d|\"[^\"]*\"|'[^']*'", " ", t or "")


def has(t, pat):
    """Case-insensitive: a faithful answer capitalises "Rebase" and "Tcp". This check
    is for content that vanished, not for case that moved."""
    return bool(re.search(pat, t or "", re.I))


def de_density(t):
    words = prose(t).split()
    if not words:
        return 0.0
    hits = len(re.findall(DE_WORDS, t, re.I)) + len(re.findall(r"[ßäöüÄÖÜ]", t))
    return round(hits / len(words), 3)


def shared_words(draft, out):
    """Share of the OUTPUT's content words the DRAFT already had. An edited copy keeps
    most of them (0.67–0.75 measured); a real translation shares almost none (0.07)."""
    def words(x):
        return {w for w in re.split(r"[^\w]+", prose(x).lower()) if len(w) >= 3}
    d, o = words(draft), words(out)
    return round(len(o & d) / len(o), 2) if o else 0.0


def proxy_evidence(path):
    """Per-model translate-call wire facts from scripts/ab-proxy.mjs, if it was running."""
    ev = {}
    if not path or not os.path.exists(path):
        return ev
    for line in io.open(path, encoding="utf-8"):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if r.get("kind") == "TRANSLATE":
            ev.setdefault(r.get("model", "?"), []).append(r)
    return ev


def attribute(calls, cases):
    """Sequence first — the harness sends the corpus in order. When a model skips a
    case the tail shifts, so a row the sequence cannot explain is matched against the
    DRAFT's content patterns (draft text is worker-language and stable, unlike the
    output, which is the very thing under test). Still nothing to match: keep the
    sequence's case and let the flags speak."""
    out, used = [], set()
    for i, r in enumerate(calls):
        guess = cases[i % len(cases)]
        draft = r.get("in") or ""
        fits = lambda c: all(has(draft, p) for p in (c.get("must_contain") or []))
        pick = guess if fits(guess) else next((c for c in cases if c["name"] not in used and fits(c)), None)
        if pick is None:
            pick = guess
        used.add(pick["name"])
        out.append((pick, pick is not guess))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--arms", default="qwen")
    ap.add_argument("--cases", default=os.path.join(os.path.dirname(__file__), "ab-cases.json"))
    ap.add_argument("--proxy", default=None)
    a = ap.parse_args()
    cases = json.load(io.open(a.cases, encoding="utf-8"))
    arms = [x for x in a.arms.split(",") if x]
    meta = {}
    metapath = os.path.join(a.out_dir, "arms.json")
    if os.path.exists(metapath):
        for e in json.load(io.open(metapath, encoding="utf-8")):
            if isinstance(e, dict) and "arm" in e:
                meta[e["arm"]] = e  # an older arms.json held [name, model] pairs
    ev = proxy_evidence(a.proxy)
    defects = 0
    for arm in arms:
        path = os.path.join(a.out_dir, arm + ".jsonl")
        if not os.path.exists(path):
            print(f"{arm}: NO LOG at {path}")
            defects += 1
            continue
        rows = [json.loads(l) for l in io.open(path, encoding="utf-8") if l.strip()]
        rows = [r for r in rows if r.get("dir") == "reply" and r.get("mode") == "formulate"]
        calls = [r for r in rows if isinstance(r.get("ms"), (int, float)) and r["ms"] > 0]
        noops = [r for r in rows if r.get("verdict") == "noop"]
        want = meta.get(arm, {}).get("cases", len(cases)) * meta.get(arm, {}).get("repeats", 1)
        print(f"\n### {arm}: {len(calls)} model calls ({want} expected), {len(noops)} noop rows"
              + ("" if len(calls) == want else f"  ⚠ SEQUENCE DRIFT — case attribution past row {len(calls)} is unreliable"))
        for model, rws in sorted(ev.items()):
            print(f"    wire[{model}]: {len(rws)} translate calls, effort={sorted(set(str(r.get('effort')) for r in rws))},"
                  f" max_tokens={sorted(set(str(r.get('max_tokens')) for r in rws))},"
                  f" thinking median={int(statistics.median([r.get('thinking_chars', 0) for r in rws]))} chars")
        attrs = attribute(calls, cases)
        for i, r in enumerate(calls):
            c, shifted = attrs[i]
            out, draft = r.get("out") or "", r.get("in") or ""
            exp = c.get("expect", "German")
            flags = []
            if r.get("verdict") != "text":
                flags.append(f"{r.get('verdict')}/{r.get('reason')}")
            else:
                lost = [p for p in (c.get("must_contain") or []) if not has(out, p)]
                if lost:
                    flags.append("lost-content:" + ",".join(lost)[:44])
                lang = (r.get("lang") or "").lower()
                if lang and lang not in (exp.lower(), {"German": "deutsch", "English": "englisch"}.get(exp, "").lower()):
                    flags.append(f"lang={r.get('lang')}")
                if len(prose(out).split()) >= MIN_PROSE_WORDS:
                    if exp == "German" and de_density(out) < 0.06:
                        flags.append(f"not-german(de={de_density(out)})")
                    if exp == "German" and re.search(SIE, unquote(out)):
                        flags.append("sie-form")
                    if exp == "German" and shared_words(draft, out) >= 0.6:
                        flags.append(f"paraphrase(shared={shared_words(draft, out)})")
                else:
                    flags.append("thin-prose(unjudged)")
            print(f"  [{i:>3}] {c['name']:<20} {r['ms']:>6}ms  lang={str(r.get('lang')):<9}{' (realigned)' if shifted else ''} {' '.join(flags) or 'ok'}")
            if any(not f.startswith("thin-prose") for f in flags):
                defects += 1
                print(f"        draft: {' '.join(draft.split())[:150]}")
                print(f"        out:   {' '.join(out.split())[:150]}")
        if calls:
            ms = [r["ms"] for r in calls]
            print(f"    latency: median {int(statistics.median(ms))} ms, p90 {sorted(ms)[min(len(ms) - 1, int(0.9 * len(ms)))]} ms, max {max(ms)} ms")
        if len(calls) != want:
            defects += 1
    print(f"\n{'DEFECTS: ' + str(defects) if defects else 'clean on every graded case'}")
    sys.exit(1 if defects else 0)


if __name__ == "__main__":
    main()
