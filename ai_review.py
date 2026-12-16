"""Vector Metrics' AI-assisted review (rev 68): a second, advisory lane next to the metrics. Claude sees the original
and every output, unlabeled and shuffled (Vectorizer.AI's too), rates each 1-5 on a fixed rubric, says whether it is
still the same logo, reads its text (for VM-12), says in plain words what is wrong and marks where (up to MAX_FINDINGS
boxes per output, from the first pass: Claude's own findings, shown on the canvas; approximate, not measured). It runs twice, the second time
with the outputs in reverse order; a rating that moves by more than TOLERANCE between the two is marked unstable.
It runs Claude Code on this computer, signed in with the user's Claude plan: no API key and no API charges (it counts
toward the plan's usage limits). Any API-key variable is removed before starting it, so it can't fall back to API billing.
The model and the prompt are pinned: changing either means a re-baseline (bump PROMPT_VERSION).
Not calibrated against human blind ratings yet, so the app shows it as advisory only.
"""
import json
import os
import random
import shutil
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor

MODEL = "claude-opus-5-5"
PROMPT_VERSION = "ai-review-3"  # (2: run through Claude Code, pictures read from files; 3: findings, with boxes)
TOLERANCE = 1  # (rating points between the two passes)
RUBRIC = ["smudges", "stray_shapes", "color_bleed", "jagged_edges", "broken_borders", "professional"]
FAULTS = RUBRIC[:5]  # (the ones with a place on the picture)
MAX_FINDINGS = 6

PROMPT = """You are judging raster-to-vector conversions of a logo, blind. The picture files are in the current folder:
original.png is the original upload; output-A.png, output-B.png and so on are vector outputs from different vectorizers,
rendered to pictures and labeled only with letters. Read every one of them with the Read tool before answering.
Judge each output against the original, as a print shop would before printing it on a garment.

For each output, score every rubric item from 1 to 5 (5 = no problem, 3 = noticeable but acceptable, 1 = unusable):
- smudges: blotches, muddy areas or soft blurry patches where the original is clean
- stray_shapes: specks, slivers or bits of shape that aren't in the original
- color_bleed: colors leaking into neighbouring areas, wrong colors, merged or missing colors
- jagged_edges: stair-stepped, wobbly or lumpy edges and curves where the original is smooth
- broken_borders: outlines or thin lines that are broken, gapped, thinned or doubled
- professional: does it look professionally drawn, ready to print
Then give an overall rating from 1 to 5 (5 = indistinguishable in quality from a professional redraw, 1 = unusable).
same_logo: false if a viewer could mistake it for a different logo (missing or changed parts, wrong text, wrong shapes).
text_read: the exact text you can read in the output, or "" if it has none.
why: one or two plain sentences, for someone who isn't technical, on the main thing wrong (or "Looks right." if nothing).
findings: where you see the faults, at most 6, worst first ([] if none): fault (smudges, stray_shapes, color_bleed,
jagged_edges or broken_borders), a box around the place on that output's picture as fractions of its width and height
(x and y of the box's top-left corner, w and h its size, each from 0 to 1), and note: a few plain words on what is wrong there.
Finally rank all outputs best first by their letters. A background left in or removed is not a fault on its own."""

SCHEMA = {
    "type": "object",
    "properties": {
        "outputs": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "label": {"type": "string"},
                    **{k: {"type": "integer", "enum": [1, 2, 3, 4, 5]} for k in RUBRIC},
                    "rating": {"type": "integer", "enum": [1, 2, 3, 4, 5]},
                    "same_logo": {"type": "boolean"},
                    "text_read": {"type": "string"},
                    "why": {"type": "string"},
                    "findings": {"type": "array", "maxItems": MAX_FINDINGS, "items": {
                        "type": "object",
                        "properties": {"fault": {"type": "string", "enum": FAULTS},
                                       **{k: {"type": "number", "minimum": 0, "maximum": 1} for k in "xywh"},
                                       "note": {"type": "string"}},
                        "required": ["fault", "x", "y", "w", "h", "note"],
                        "additionalProperties": False}},
                },
                "required": ["label", *RUBRIC, "rating", "same_logo", "text_read", "why", "findings"],
                "additionalProperties": False,
            },
        },
        "ranking": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["outputs", "ranking"],
    "additionalProperties": False,
}


class ReviewError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def blind(ids, seed):
    """-> {id: letter}: the same shuffle for the same images, so a repeat is the same request"""
    order = sorted(ids)
    random.Random(seed).shuffle(order)
    return {i: chr(65 + n) for n, i in enumerate(order)}


# (API-key and cloud variables: any of them would make Claude Code bill that account instead of the user's plan)
NOT_PLAN = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID")


def claude_exe():
    # (the native installer puts it in ~/.local/bin, on Mac and Windows, and doesn't always add that to PATH)
    return shutil.which("claude") or shutil.which("claude", path=os.path.join(os.path.expanduser("~"), ".local", "bin"))


def one_pass(exe, original, shown):
    """shown: [(letter, png bytes)] in the order shown -> {"outputs": [...], "ranking": [...]}"""
    with tempfile.TemporaryDirectory(prefix="ai-review-") as d:
        with open(os.path.join(d, "original.png"), "wb") as f:
            f.write(original)
        for letter, png in shown:
            with open(os.path.join(d, f"output-{letter}.png"), "wb") as f:
                f.write(png)
        files = ", ".join(["original.png"] + [f"output-{L}.png" for L, _ in shown])
        env = {k: v for k, v in os.environ.items() if k not in NOT_PLAN}
        cmd = [exe, "-p", "--output-format", "json", "--json-schema", json.dumps(SCHEMA), "--model", MODEL,
               "--tools", "Read", "--allowedTools", "Read", "--permission-mode", "dontAsk", "--max-turns", "30",
               "--strict-mcp-config", "--setting-sources", "project", "--no-session-persistence"]
        try:  # (the prompt goes in on stdin: safe on Windows, where a .cmd launcher mangles long arguments)
            p = subprocess.run(cmd, input=f"Files, in this order: {files}.\n\n{PROMPT}".encode(), capture_output=True,
                               cwd=d, env=env, timeout=900)
        except subprocess.TimeoutExpired:
            raise ReviewError(504, "Claude took over 15 minutes; try again.")
    try:
        out = json.loads(p.stdout)
    except ValueError:
        out = {}
    said = " ".join([str(out.get("result") or ""), *map(str, out.get("errors") or []), p.stderr.decode(errors="replace")[-300:]]).strip()
    if isinstance(out.get("structured_output"), dict):
        return out["structured_output"]
    low = said.lower()
    if "log in" in low or "login" in low or "authenticat" in low:
        raise ReviewError(401, "Claude Code isn't signed in: open a terminal, run  claude  and sign in with your Claude account, then try again.")
    if "limit" in low:
        raise ReviewError(429, f"Your Claude plan's usage limit was reached; try again later. ({said[:200]})")
    raise ReviewError(502, f"Claude Code didn't return a review: {said[:300] or 'no answer'}")


def findings(raw):
    """Claude's boxes, kept inside the picture: [{fault, x, y, w, h, note}]"""
    out = []
    for f in (raw if isinstance(raw, list) else [])[:MAX_FINDINGS]:
        try:
            x, y = min(max(float(f["x"]), 0), 1), min(max(float(f["y"]), 0), 1)
            w, h = min(max(float(f["w"]), 0), 1 - x), min(max(float(f["h"]), 0), 1 - y)
        except (KeyError, TypeError, ValueError):
            continue
        if f.get("fault") in FAULTS and w > 0 and h > 0:
            out.append({"fault": f["fault"], "x": x, "y": y, "w": w, "h": h, "note": str(f.get("note", ""))[:200]})
    return out


def combine(letters, a, b):
    """letters: {id: letter}; a, b: the two passes -> {id: the review}, a rating is the two passes' mean"""
    by = lambda p: {o["label"].strip().upper(): o for o in p["outputs"]}
    pa, pb = by(a), by(b)
    rank = lambda p, L: p["ranking"].index(L) + 1 if L in p["ranking"] else None
    out = {}
    for i, L in letters.items():
        x, y = pa.get(L), pb.get(L)
        if not x or not y:
            out[i] = {"error": "Missing from an AI pass"}
            continue
        ranks = [r for r in (rank(a, L), rank(b, L)) if r]
        out[i] = {
            "label": L,
            "rating": (x["rating"] + y["rating"]) / 2,
            "passes": [x["rating"], y["rating"]],
            "stable": abs(x["rating"] - y["rating"]) <= TOLERANCE,
            "rubric": {k: (x[k] + y[k]) / 2 for k in RUBRIC},
            "same_logo": x["same_logo"] and y["same_logo"],
            "text_read": x["text_read"],
            "why": x["why"],
            "findings": findings(x.get("findings")),
            "rank": sum(ranks) / len(ranks) if ranks else None,
        }
    return out


def review(original, outputs, seed, exe):
    """original: png bytes; outputs: {id: png bytes}; exe: the claude command -> the JSON the page gets"""
    letters = blind(outputs, seed)
    shown = sorted(((L, outputs[i]) for i, L in letters.items()))
    with ThreadPoolExecutor(2) as pool:  # (both passes at once; the second sees the outputs in reverse order)
        a, b = pool.map(lambda order: one_pass(exe, original, order), [shown, shown[::-1]])
    return {"model": MODEL, "prompt": PROMPT_VERSION, "tolerance": TOLERANCE, "count": len(outputs), "results": combine(letters, a, b)}


if __name__ == "__main__":  # self-check, no API calls: python3 ai_review.py
    L = blind(["x", "y", "z"], "seed")
    assert sorted(L.values()) == ["A", "B", "C"] and L == blind(["z", "y", "x"], "seed")
    row = lambda lab, r, same=True: {"label": lab, **{k: r for k in RUBRIC}, "rating": r, "same_logo": same, "text_read": "", "why": "w"}
    inv = {v: k for k, v in L.items()}
    a = {"outputs": [row("A", 5), row("B", 2), row("C", 4)], "ranking": ["A", "C", "B"]}
    b = {"outputs": [row("A", 4), row("B", 5, False), row("c", 4)], "ranking": ["C", "A", "B"]}
    c = combine(L, a, b)
    assert c[inv["A"]]["rating"] == 4.5 and c[inv["A"]]["stable"] and c[inv["A"]]["rank"] == 1.5
    assert not c[inv["B"]]["stable"] and not c[inv["B"]]["same_logo"] and c[inv["B"]]["rank"] == 3
    assert c[inv["C"]]["rating"] == 4  # (a lower-case label still counts)
    assert combine(L, {"outputs": [], "ranking": []}, b)[inv["A"]] == {"error": "Missing from an AI pass"}
    assert c[inv["A"]]["findings"] == []
    got = findings([{"fault": "smudges", "x": 0.9, "y": -1, "w": 0.5, "h": 0.2, "note": "n"}, {"fault": "professional", "x": 0, "y": 0, "w": 1, "h": 1},
                    {"fault": "jagged_edges", "x": "a"}, {"fault": "stray_shapes", "x": 0.5, "y": 0.5, "w": 0, "h": 0.1}])
    assert len(got) == 1 and abs(got[0]["w"] - 0.1) < 1e-9 and got[0]["y"] == 0  # (clipped to the picture; bad ones dropped)
    print("ai_review self-check ok")
