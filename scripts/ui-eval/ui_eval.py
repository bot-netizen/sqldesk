#!/usr/bin/env python3
"""
ui-eval: check a page of the running app against its mock, exactly.

The mocks in plan/mocks/ are the spec for a screen, so they are also its test.
This opens the mock and the real page in the same browser, at the same size,
with the same fonts (the app's own files, served to the mock too), and
compares them three ways:

1. Every element the mock marks with `data-test` must exist in the app with
   the same `data-test`, paired by name and order inside a root.
2. Each pair must have the same size, the same offset from its nearest
   marked ancestor, the same text (leaves only) and the same computed type,
   colour, border, radius, padding and gap.
3. The two screenshots, with masked regions blanked, must not differ by more
   than a sliver of pixels (a fragment at the best alignment within the
   box tolerance, a whole page as it lies). A pixel differs when a channel is off by more
   than 24, which a near-white canvas can be wrong by and still pass, so a
   page also has:
4. For a root marked `absolute`, the colour painted at the page's edges
   (each corner below the top bar, and halfway down each side) must be the
   mock's exactly. A root marked `absolute` is a whole page and is
   compared as the whole screen; any other root is a fragment (one cell of a
   mock's artboards) and is compared as a screenshot of that element alone.

A spec's `actions` put the app in the state the mock draws before anything
is measured: click, hover, press, scroll, move the pointer, or wait_for a
selector to appear.

A state the signed-in user cannot reach on the test instance (a cluster
their groups cannot use, for an admin who can use them all) comes from
`responses`: each names a URL pattern and the JSON values to set in what the
server answered, with why. The page is otherwise the real one:

  "responses": [{"url": "/api/notebooks/\\d+$", "why": "an admin can use every cluster",
                 "set": [{"path": ["compute_choices", 2, "usable"], "value": false}]}]

The mock can soften a check where the content is data, not design. Tokens
combine ("data mask"):
  data-eval="data"  its text is live (times, counts, names a fixture sets).
                    Before measuring, the app element's text nodes are
                    replaced by the mock's, one for one, so width and
                    position still count; when the two have a different
                    number of text nodes, only width and x are skipped.
  data-eval="mask"  drawn by something else (a chart, an editor): its pixels
                    are blanked in the diff and its descendants are not
                    paired. Its own box and styles are still checked.
  data-eval="nopos" its position is not part of the design (a popover)

A mock drawn on an artboard narrower than the page (a sheet of states at
936px, say) is compared at the artboard's width: the spec's `app_style` is
CSS added to the app page before anything is measured, and narrows the
column the parts sit in -- never the parts themselves.

Two mocks can disagree: one draws a part of the page in passing, another
draws it as the subject. A spec names those checks in `conflicts`, each with
the mock that wins and why:

  "conflicts": [{"key": "CellHandle#\\d+", "check": ".*",
                 "why": "Main.dc.html draws the name as a rename button"}]

`key` and `check` are regular expressions over a failure's element and
check (a root's pixel check is `@rootN` / `pixels`). A failure they match is
listed in the report under its reason and not counted. Nothing else is
excused, and an entry that matched nothing is itself reported, so a stale
excuse cannot hide a later change.

An element with opacity 0 counts as not shown (hover-only controls). The
viewport is as tall as the mock, so nothing is compared below a fold.

Usage (inside a pod that reaches the app, with Playwright installed):

  python ui_eval.py --spec specs/notebook-main.json --base http://sqldesk.default.svc:5000 \
      --key-file /tmp/key --vars /tmp/fixture.json --out /tmp/eval/main

Exit status 0 when nothing failed, 1 otherwise. The report is in
<out>/report.md, with mock.png, app.png and diff.png beside it.
"""
import argparse
import base64
import json
import re
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

TEXT_PROPS = (
    "fontFamily",
    "fontSize",
    "fontWeight",
    "fontStyle",
    "lineHeight",
    "letterSpacing",
    "textTransform",
    "textDecorationLine",
    "textAlign",
    "color",
)

STYLE_PROPS = [
    "fontFamily",
    "fontSize",
    "fontWeight",
    "fontStyle",
    "lineHeight",
    "letterSpacing",
    "textTransform",
    "textDecorationLine",
    "textAlign",
    "color",
    "backgroundColor",
    "borderTopWidth",
    "borderRightWidth",
    "borderBottomWidth",
    "borderLeftWidth",
    "borderTopColor",
    "borderRightColor",
    "borderBottomColor",
    "borderLeftColor",
    "borderTopStyle",
    "borderRightStyle",
    "borderBottomStyle",
    "borderLeftStyle",
    "borderTopLeftRadius",
    "borderTopRightRadius",
    "borderBottomLeftRadius",
    "borderBottomRightRadius",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "columnGap",
    "rowGap",
    "opacity",
    "display",
]

SIDES = ("Top", "Right", "Bottom", "Left")

COLLECT = """
({roots, props, textProps, sync}) => {
  const out = [];
  const synced = [];
  const has = (el, value) => ((el.getAttribute && el.getAttribute('data-eval')) || '').split(/\\s+/).includes(value);
  const flag = (el, root, value) => {
    for (let at = el; at; at = at.parentElement) {
      if (has(at, value)) return true;
      if (at === root) break;
    }
    return false;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    for (let at = el; at && at.nodeType === 1; at = at.parentElement) {
      const s = getComputedStyle(at);
      if (s.visibility === 'hidden' || s.display === 'none' || parseFloat(s.opacity) === 0) return false;
    }
    return true;
  };
  const textNodes = (el) => {
    const found = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.trim()) found.push(n);
    return found;
  };
  roots.forEach((sel, ri) => {
    const root = document.querySelector(sel);
    if (!root) { out.push({root: ri, missing: true, selector: sel}); return; }
    const syncing = sync && sync[ri];
    const all = [root, ...root.querySelectorAll('[data-test]')];
    const counts = {};
    const keyOf = new Map();
    for (const el of all) {
      const name = el === root ? '@root' : el.getAttribute('data-test');
      if (el !== root && !visible(el)) continue;
      counts[name] = (counts[name] === undefined ? -1 : counts[name]) + 1;
      const key = name + '#' + counts[name];
      keyOf.set(el, key);
      if (syncing && syncing[key] && !el.querySelector('[data-test]')) {
        const nodes = textNodes(el);
        const words = syncing[key];
        if (nodes.length === words.length) {
          nodes.forEach((n, i) => { n.nodeValue = words[i]; });
          synced.push(key);
        }
      }
    }
    for (const el of all) {
      if (!keyOf.has(el)) continue;
      const key = keyOf.get(el);
      let parent = null;
      if (el !== root) {
        for (let at = el.parentElement; at; at = at.parentElement) {
          if (keyOf.has(at)) { parent = keyOf.get(at); break; }
          if (at === root) { parent = '@root#0'; break; }
        }
      }
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const styles = {};
      for (const p of props) styles[p] = s[p];
      const leaf = !el.querySelector('[data-test]');
      const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim());
      out.push({
        root: ri, key, parent, leaf, ownText,
        rect: {x: r.x, y: r.y, w: r.width, h: r.height},
        styles,
        text: leaf ? (el.innerText || '').replace(/\\s+/g, ' ').trim() : null,
        data: flag(el, root, 'data'),
        mask: flag(el.parentElement, root, 'mask'),
        maskSelf: has(el, 'mask'),
        nopos: flag(el, root, 'nopos'),
        // As the mock shows them: where its white-space collapses, a run of
        // spaces is one, so an app that keeps spaces (pre-wrap) gets one too.
        texts: leaf && flag(el, root, 'data') ? textNodes(el).map((t) =>
          /^(normal|nowrap)$/.test(getComputedStyle(t.parentElement).whiteSpace)
            ? t.nodeValue.replace(/[ \\t\\n\\r\\f]+/g, ' ') : t.nodeValue) : null,
        // How the words a leaf holds in unmarked children are set: those are
        // what shows, not the leaf's own (unseen) type.
        inner: leaf && !ownText ? textNodes(el).map((t) => {
          const ts = getComputedStyle(t.parentElement);
          return Object.fromEntries(textProps.map((p) => [p, ts[p]]));
        }) : null,
        synced: synced.includes(key),
      });
    }
  });
  return out;
}
"""

CANVAS = """
(top) => {
  // What is painted at each point: the first background that is not
  // transparent, from the element there up to the root.
  const w = window.innerWidth, h = window.innerHeight;
  const points = [[4, top + 4], [w - 4, top + 4], [4, h / 2], [w - 4, h / 2], [4, h - 4], [w - 4, h - 4]];
  return points.map(([x, y]) => {
    let el = document.elementFromPoint(x, y);
    while (el) {
      const bg = getComputedStyle(el).backgroundColor;
      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
        return {x, y, color: bg};
      }
      el = el.parentElement;
    }
    return {x, y, color: 'rgb(255, 255, 255)'};
  });
}
"""

FONT_FACES = """
() => {
  const faces = [];
  for (const sheet of document.styleSheets) {
    let rules;
    try { rules = sheet.cssRules; } catch (e) { continue; }
    for (const rule of rules) {
      if (rule.constructor.name !== 'CSSFontFaceRule') continue;
      const base = sheet.href || location.href;
      faces.push(rule.cssText.replace(/url\\((['"]?)([^'")]+)\\1\\)/g,
        (m, q, u) => 'url("' + new URL(u, base).href + '")'));
    }
  }
  return faces;
}
"""

PIXEL_DIFF = """
async ({a, b, masks, threshold, shift}) => {
  const load = (src) => new Promise((ok, no) => {
    const img = new Image(); img.onload = () => ok(img); img.onerror = no; img.src = src;
  });
  const [ia, ib] = await Promise.all([load(a), load(b)]);
  const w = Math.min(ia.width, ib.width), h = Math.min(ia.height, ib.height);
  const draw = (img) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d'); x.drawImage(img, 0, 0);
    x.fillStyle = '#ff00ff';
    // Out to whole pixels: a masked element's half-covered edge row is its
    // own drawing, not the page's.
    for (const m of masks) {
      const x0 = Math.floor(m.x), y0 = Math.floor(m.y);
      x.fillRect(x0, y0, Math.ceil(m.x + m.w) - x0, Math.ceil(m.y + m.h) - y0);
    }
    return x.getImageData(0, 0, w, h);
  };
  const da = draw(ia), db = draw(ib);
  // Where the masks lie, so that a pixel masked on either side is skipped
  // at any offset (the masks do not move with the app's picture).
  const hidden = new Uint8Array(w * h);
  for (const m of masks) {
    for (let y = Math.max(0, Math.floor(m.y)); y < Math.min(h, Math.ceil(m.y + m.h)); y++) {
      for (let x = Math.max(0, Math.floor(m.x)); x < Math.min(w, Math.ceil(m.x + m.w)); x++) hidden[y * w + x] = 1;
    }
  }
  // Compared at each offset of the app's picture within `shift` pixels, and
  // the best kept: a fragment half a pixel lower is rasterised a whole pixel
  // lower, and its position is the box checks' business, within the same 1px.
  const at = (dx, dy, paint) => {
    let differing = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const bx = x + dx, by = y + dy;
        let d = 255;
        if (bx >= 0 && by >= 0 && bx < w && by < h) {
          const j = (by * w + bx) * 4;
          d = Math.max(Math.abs(da.data[i] - db.data[j]), Math.abs(da.data[i+1] - db.data[j+1]),
                       Math.abs(da.data[i+2] - db.data[j+2]));
        }
        // A pixel the shift pushed off the edge is not a difference.
        const off = d === 255 && (bx < 0 || by < 0 || bx >= w || by >= h);
        const masked = hidden[y * w + x] || (!off && hidden[by * w + bx]);
        const differs = !off && !masked && d > threshold;
        if (differs) differing++;
        if (paint) {
          if (differs) {
            paint.data[i] = 230; paint.data[i+1] = 30; paint.data[i+2] = 60; paint.data[i+3] = 255;
          } else {
            const g = 255 - (255 - da.data[i+1]) / 4;
            paint.data[i] = g; paint.data[i+1] = g; paint.data[i+2] = g; paint.data[i+3] = 255;
          }
        }
      }
    }
    return differing;
  };
  let best = {dx: 0, dy: 0, differing: at(0, 0, null)};
  for (let dy = -shift; dy <= shift; dy++) {
    for (let dx = -shift; dx <= shift; dx++) {
      if (!dx && !dy) continue;
      const differing = at(dx, dy, null);
      if (differing < best.differing) best = {dx, dy, differing};
    }
  }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d');
  const out = x.createImageData(w, h);
  at(best.dx, best.dy, out);
  x.putImageData(out, 0, 0);
  return {differing: best.differing, total: w * h, width: w, height: h, offset: [best.dx, best.dy],
          sizes: [[ia.width, ia.height], [ib.width, ib.height]], png: c.toDataURL('image/png')};
}
"""


def mock_page(source):
    """A .dc.html mock as a plain page: its helmet becomes the head."""
    helmet = re.search(r"<helmet>(.*?)</helmet>", source, re.S)
    body = re.search(r"<x-dc>(.*?)</x-dc>", source, re.S)
    if not body:
        raise SystemExit("Not a .dc.html mock: no <x-dc> element.")
    head = helmet.group(1) if helmet else ""
    content = body.group(1).replace(helmet.group(0), "") if helmet else body.group(1)
    title = re.search(r"<title>(.*?)</title>", source, re.S)
    lang = re.search(r'<html lang="([^"]+)"', source)
    return (
        '<!doctype html><html lang="{}"><head><meta charset="utf-8"><title>{}</title>{}</head>'
        "<body>{}</body></html>".format(
            lang.group(1) if lang else "en",
            title.group(1) if title else "mock",
            head,
            content,
        )
    )


def aliased_faces(faces):
    """The app's @font-face rules, renamed to the families the mocks ask for."""
    renamed = []
    for face in faces:
        face = re.sub(r'font-family:\s*"?([^";]+?) Variable"?;', r'font-family: "\1";', face)
        renamed.append(face)
    return "\n".join(renamed)


def family(value):
    first = value.split(",")[0].strip().strip("\"'").lower()
    return re.sub(r" variable$", "", first)


def px(value):
    match = re.fullmatch(r"(-?[\d.]+)px", value or "")
    return float(match.group(1)) if match else None


def same_style(prop, mock, app):
    if prop == "fontFamily":
        return family(mock) == family(app)
    a, b = px(mock), px(app)
    if a is not None and b is not None:
        return abs(a - b) <= 0.5
    if prop == "opacity":
        return abs(float(mock) - float(app)) <= 0.01
    if prop == "textAlign":
        # The app's pages are left to right, where these draw the same.
        same = {"start": "left", "end": "right"}
        return same.get(mock, mock) == same.get(app, app)
    return mock == app


def style_diffs(mock, app):
    """The computed styles that differ, ignoring what cannot show."""
    found = []
    ms, aps = mock["styles"], app["styles"]
    hidden_sides = set()
    for side in SIDES:
        none_m = px(ms["border%sWidth" % side]) == 0 or ms["border%sStyle" % side] == "none"
        none_a = px(aps["border%sWidth" % side]) == 0 or aps["border%sStyle" % side] == "none"
        if none_m and none_a:
            hidden_sides.add(side)
    layout = ms["display"] in ("flex", "inline-flex", "grid", "inline-grid")
    for prop in STYLE_PROPS:
        if prop == "display":
            continue
        if prop in ("columnGap", "rowGap") and not layout:
            continue
        if prop.startswith("border") and any(prop.startswith("border" + side) for side in hidden_sides):
            if not prop.endswith("Radius"):
                continue
        # An element's type only shows through text it holds itself; what its
        # marked children show is checked on them, and the words a leaf holds
        # in unmarked children are checked as they are set, below.
        if prop in TEXT_PROPS and not mock["ownText"]:
            continue
        if not same_style(prop, ms[prop], aps[prop]):
            found.append((prop, ms[prop], aps[prop]))
    for index, (mt, at) in enumerate(zip(mock.get("inner") or [], app.get("inner") or [])):
        for prop in TEXT_PROPS:
            if not same_style(prop, mt[prop], at[prop]):
                found.append(("text %d %s" % (index + 1, prop), mt[prop], at[prop]))
    return found


def compare_pair(key, mi, ai, m, a, root, tolerance):
    """The differences between one mock element and its app twin."""
    failures = []
    # A data leaf whose words could not be given the mock's text is as wide
    # as its data, which says nothing about the design.
    loose = mi["data"] and mi["leaf"] and not ai.get("synced")
    for dim in ("w", "h"):
        if dim == "w" and loose:
            continue
        if abs(mi["rect"][dim] - ai["rect"][dim]) > tolerance:
            label = "width" if dim == "w" else "height"
            failures.append((key, label, round(mi["rect"][dim], 1), round(ai["rect"][dim], 1)))
    parent = mi["parent"]
    if parent and not mi["nopos"] and parent in m and parent in a:
        for dim in ("x", "y"):
            if dim == "x" and loose:
                continue
            om = mi["rect"][dim] - m[parent]["rect"][dim]
            oa = ai["rect"][dim] - a[parent]["rect"][dim]
            if abs(om - oa) > tolerance:
                failures.append((key, "offset %s in %s" % (dim, parent), round(om, 1), round(oa, 1)))
    elif key == "@root#0" and root.get("absolute"):
        for dim in ("x", "y"):
            if abs(mi["rect"][dim] - ai["rect"][dim]) > tolerance:
                failures.append(
                    (
                        key,
                        "position " + dim,
                        round(mi["rect"][dim], 1),
                        round(ai["rect"][dim], 1),
                    )
                )
    if mi["leaf"] and not mi["maskSelf"] and not mi["data"] and mi["text"] != ai["text"]:
        failures.append((key, "text", mi["text"], ai["text"]))
    for prop, mv, av in style_diffs(mi, ai):
        failures.append((key, prop, mv, av))
    return failures


def compare(spec, mock_items, app_items, tolerance):
    failures, notes = [], []
    for ri, root in enumerate(spec["roots"]):
        m = {i["key"]: i for i in mock_items if i["root"] == ri and not i.get("missing")}
        a = {i["key"]: i for i in app_items if i["root"] == ri and not i.get("missing")}
        if not m:
            failures.append((root["mock"], "root", "missing in the mock", ""))
            continue
        if not a:
            failures.append((root["app"], "root", "present", "missing in the app"))
            continue
        for key, mi in m.items():
            if mi["mask"] and not mi["maskSelf"]:
                continue
            if key not in a:
                failures.append((key, "missing", "present", "missing in the app"))
                continue
            found = compare_pair(key, mi, a[key], m, a, root, tolerance)
            if len(spec["roots"]) > 1:
                # Which root, when there are several: each numbers its own.
                found = [("{}:{}".format(ri, one[0]),) + tuple(one[1:]) for one in found]
            failures += found
        extra = sorted(set(a) - set(m))
        if extra:
            notes.append("Marked in the app but not in the mock (not checked): " + ", ".join(extra))
    return failures, notes


def act(app, steps):
    """Put the app page in the state the mock draws (a hover, an open menu)."""
    for step in steps:
        if "click" in step:
            app.locator(step["click"]).nth(step.get("nth", 0)).click()
        elif "hover" in step:
            app.locator(step["hover"]).nth(step.get("nth", 0)).hover()
        elif "press" in step:
            app.keyboard.press(step["press"])
        elif "move" in step:
            # The pointer off whatever was clicked, so it is not drawn hovered.
            app.mouse.move(*step["move"])
        elif "wait_for" in step:
            # Something the page does on its own time, like Run all ending.
            app.wait_for_selector(step["wait_for"], timeout=step.get("timeout", 60000))
        elif "scroll" in step:
            app.evaluate(
                "([s, y]) => { const el = document.querySelector(s); if (el) el.scrollTop = y; }",
                [step["scroll"], step.get("to", 0)],
            )
        app.wait_for_timeout(step.get("wait", 300))


def excuse(conflicts, failures):
    """Split off the failures a spec's `conflicts` name, each with its reason."""
    kept, excused, used = [], [], set()
    for failure in failures:
        key_, check = str(failure[0]), str(failure[1])
        why = None
        for index, conflict in enumerate(conflicts):
            if re.fullmatch(conflict["key"], key_) and re.fullmatch(conflict.get("check", ".*"), check):
                why = conflict["why"]
                used.add(index)
                break
        if why:
            excused.append((failure, why))
        else:
            kept.append(failure)
    for index, conflict in enumerate(conflicts):
        if index not in used:
            kept.append((conflict["key"], "conflict", "excuses something", "matched nothing"))
    return kept, excused


def report(out, title, line, failures, notes, share, rects=None, excused=None):
    excused = excused or []
    lines = [
        "# ui-eval: " + title,
        "",
        line,
        "",
        "**{}** · {} failures · {:.2%} of pixels differ{}".format(
            "PASS" if not failures else "FAIL",
            len(failures),
            share,
            " · {} where the mocks disagree".format(len(excused)) if excused else "",
        ),
        "",
    ]
    if failures:
        lines += ["| element | check | mock | app |", "|---|---|---|---|"]
        for key_, check, want, got in failures:
            lines.append("| `{}` | {} | {} | {} |".format(key_, check, want, got))
    if excused:
        lines += ["", "Where this mock disagrees with another (not counted):", ""]
        lines += [
            "| element | check | this mock | app | why |",
            "|---|---|---|---|---|",
        ]
        for (key_, check, want, got), why in excused:
            lines.append("| `{}` | {} | {} | {} | {} |".format(key_, check, want, got, why))
    for note in notes:
        lines += ["", note]
    (out / "report.md").write_text("\n".join(lines) + "\n")
    (out / "report.json").write_text(
        json.dumps(
            {
                "failures": failures,
                "excused": excused,
                "notes": notes,
                "pixels": share,
                "rects": rects or [],
            },
            indent=1,
            default=str,
        )
    )
    print("\n".join(lines))


def keyed_route(key, base, responses):
    """
    The app's requests, signed in by API key, with a spec's `responses`
    patched into the JSON the server answers: the page drawn as the mock
    draws it where live data cannot be made to say the same.
    """
    patches = [(re.compile(one["url"]), one["set"]) for one in responses]

    def with_key(route):
        url = route.request.url
        if not (key and url.startswith(base)):
            route.continue_()
            return
        headers = dict(route.request.headers, authorization="Key " + key)
        sets = [s for pattern, s in patches if pattern.search(url.split("?", 1)[0])]
        if not sets:
            route.continue_(headers=headers)
            return
        answer = route.fetch(headers=headers)
        body = answer.json()
        for one in sets:
            for change in one:
                *walk, last = change["path"]
                target = body
                for step in walk:
                    target = target[step]
                target[last] = change["value"]
        route.fulfill(response=answer, json=body)

    return with_key


def verdict(spec, mock_items, app_items, canvas, shares, errors):
    """What failed, what is only noted, the worst pixel share, and what a spec's conflicts excuse."""
    failures, notes = compare(spec, mock_items, app_items, spec.get("tolerance", 1))
    for want, got in canvas:
        if want["color"] != got["color"]:
            failures.append(
                (
                    "@canvas",
                    "colour at %d,%d" % (want["x"], want["y"]),
                    want["color"],
                    got["color"],
                )
            )
    allowed = spec.get("pixel_threshold", 0.002)
    for label, share in shares:
        if share > allowed:
            failures.append(
                (
                    label,
                    "pixels",
                    "≤ {:.2%}".format(allowed),
                    "{:.2%} differ".format(share),
                )
            )
    share = max([one for _, one in shares] or [0.0])
    failures, excused = excuse(spec.get("conflicts", []), failures)
    if errors:
        failures.append(("@page", "script errors", "none", "; ".join(errors)[:300]))
    return failures, notes, share, excused


def run(args):
    spec = json.loads(Path(args.spec).read_text())
    values = json.loads(Path(args.vars).read_text()) if args.vars else {}
    key = Path(args.key_file).read_text().strip() if args.key_file else None
    mock_file = Path(args.spec).parent.joinpath(spec["mock"]).resolve()
    if args.mocks:
        mock_file = Path(args.mocks) / Path(spec["mock"]).name
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    base = args.base.rstrip("/")
    path = spec["path"].format(**values)
    width = spec.get("width", 1440)
    mock_roots = [r["mock"] for r in spec["roots"]]
    app_roots = [r["app"] for r in spec["roots"]]

    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--no-sandbox", "--font-render-hinting=none"])

        with_key = keyed_route(key, base, spec.get("responses", []))

        # The app first: its fonts are the ones both pages are drawn with.
        app = browser.new_page(viewport={"width": width, "height": spec.get("height", 1000)})
        errors = []
        app.on("pageerror", lambda e: errors.append(str(e)))
        app.route("**/*", with_key)
        app.goto(base + path, wait_until="networkidle")
        app.wait_for_selector(spec["ready"], timeout=30000)
        if spec.get("app_style"):
            app.add_style_tag(content=spec["app_style"])
        faces = app.evaluate(FONT_FACES)

        mock = browser.new_page(viewport={"width": width, "height": spec.get("height", 1000)})
        mock_html = mock_page(mock_file.read_text())
        mock_url = base + "/__ui_eval_mock__"
        font_css = aliased_faces(faces)

        def serve_mock(route):
            url = route.request.url
            if url.startswith(mock_url):
                route.fulfill(status=200, content_type="text/html", body=mock_html)
            elif url.startswith("https://fonts.googleapis.com/"):
                route.fulfill(status=200, content_type="text/css", body=font_css)
            elif url.startswith("https://fonts.gstatic.com/"):
                route.abort()
            else:
                route.continue_()

        mock.route("**/*", serve_mock)
        mock.goto(mock_url, wait_until="networkidle")
        mock.evaluate("document.fonts.ready")
        height = spec.get("height") or mock.evaluate("document.documentElement.scrollHeight")
        mock.set_viewport_size({"width": width, "height": height})
        app.set_viewport_size({"width": width, "height": height})

        act(app, spec.get("actions", []))
        app.evaluate("document.fonts.ready")
        app.wait_for_timeout(spec.get("settle", 800))

        mock_items = mock.evaluate(
            COLLECT,
            {
                "roots": mock_roots,
                "props": STYLE_PROPS,
                "textProps": list(TEXT_PROPS),
                "sync": None,
            },
        )
        # Live data is not design: the app's data leaves are given the mock's
        # words before anything is measured, so layout is compared on equal text.
        sync = {}
        for item in mock_items:
            if item.get("texts"):
                # Keyed by the root's index as a string: Playwright passes
                # only string keys into the page.
                sync.setdefault(str(item["root"]), {})[item["key"]] = item["texts"]
        app_items = app.evaluate(
            COLLECT,
            {
                "roots": app_roots,
                "props": STYLE_PROPS,
                "textProps": list(TEXT_PROPS),
                "sync": sync,
            },
        )
        canvas = []
        if any(root.get("absolute") for root in spec["roots"]):
            # Below whatever the spec masks at the top (the app's own bar).
            top = max([m["y"] + m["h"] for m in spec.get("masks", []) if m["y"] == 0] or [0])
            canvas = list(zip(mock.evaluate(CANVAS, top), app.evaluate(CANVAS, top)))
        app.wait_for_timeout(100)
        shares = pixel_checks(browser, mock, app, spec, mock_items, app_items, out)
        browser.close()

    failures, notes, share, excused = verdict(spec, mock_items, app_items, canvas, shares, errors)

    title = spec.get("name", Path(args.spec).stem)
    line = "Mock `{}` against `{}` at {}×{}.".format(spec["mock"], path, width, height)
    # Every pair's boxes, unrounded: a whole page a fraction of a pixel off
    # passes every box check and still fails on pixels, and this says where
    # the fraction starts.
    app_by = {(i["root"], i["key"]): i for i in app_items if not i.get("missing")}
    rects = [
        {
            "key": i["key"],
            "mock": i["rect"],
            "app": app_by[(i["root"], i["key"])]["rect"],
        }
        for i in mock_items
        if not i.get("missing") and (i["root"], i["key"]) in app_by
    ]
    report(out, title, line, failures, notes, share, rects, excused)
    return 0 if not failures else 1


def pixel_checks(browser, mock, app, spec, mock_items, app_items, out):
    """
    The pixels, compared where the spec's roots say.

    A root marked `absolute` is a whole page, and the two pages are compared
    whole (once, however many such roots there are). Any other root is a
    fragment -- one cell among a mock's artboards -- and is compared as an
    element screenshot of each side, with its masks moved into the element's
    own coordinates. Returns (label, share of pixels that differ) per check.
    """
    masked = {(i["root"], i["key"]) for i in mock_items if i.get("maskSelf")}
    threshold = spec.get("pixel_channel_threshold", 24)
    differ = browser.new_page()
    shares = []

    def diff(a_png, b_png, masks, name, shift=0):
        found = differ.evaluate(
            PIXEL_DIFF,
            {
                "a": "data:image/png;base64," + base64.b64encode(a_png).decode(),
                "b": "data:image/png;base64," + base64.b64encode(b_png).decode(),
                "masks": masks,
                "threshold": threshold,
                "shift": shift,
            },
        )
        (out / name).write_bytes(base64.b64decode(found["png"].split(",", 1)[1]))
        return found["differing"] / float(found["total"] or 1)

    roots = spec["roots"]
    if any(root.get("absolute") for root in roots):
        whole = {ri for ri, root in enumerate(roots) if root.get("absolute")}
        masks = [
            i["rect"] for i in mock_items + app_items if i["root"] in whole and (i["root"], i.get("key")) in masked
        ]
        masks += spec.get("masks", [])
        mock_png = mock.screenshot(path=str(out / "mock.png"))
        app_png = app.screenshot(path=str(out / "app.png"))
        shares.append(("@page", diff(mock_png, app_png, masks, "diff.png")))

    for ri, root in enumerate(roots):
        if root.get("absolute"):
            continue
        origin = {}
        for side, items in (("mock", mock_items), ("app", app_items)):
            found = [i for i in items if i["root"] == ri and i.get("key") == "@root#0"]
            origin[side] = found[0]["rect"] if found else None
        if not origin["mock"] or not origin["app"]:
            continue
        masks = []
        for side, items in (("mock", mock_items), ("app", app_items)):
            at = origin[side]
            for i in items:
                if i["root"] == ri and (ri, i.get("key")) in masked:
                    r = i["rect"]
                    masks.append(
                        {
                            "x": r["x"] - at["x"],
                            "y": r["y"] - at["y"],
                            "w": r["w"],
                            "h": r["h"],
                        }
                    )
        mock_png = mock.locator(root["mock"]).first.screenshot(path=str(out / "mock-{}.png".format(ri)))
        app_png = app.locator(root["app"]).first.screenshot(path=str(out / "app-{}.png".format(ri)))
        # Best of the offsets within the box checks' own tolerance; a whole
        # page is compared where it lies (a page a pixel low is a failure).
        shift = int(spec.get("tolerance", 1))
        shares.append(
            (
                "@root{}".format(ri),
                diff(mock_png, app_png, masks, "diff-{}.png".format(ri), shift),
            )
        )
    return shares


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--spec", required=True)
    parser.add_argument("--base", required=True)
    parser.add_argument("--key-file")
    parser.add_argument("--vars", help="JSON of values for the spec's path, e.g. the fixture's ids")
    parser.add_argument("--mocks", help="Directory holding the mocks, when not beside the spec")
    parser.add_argument("--out", required=True)
    sys.exit(run(parser.parse_args()))


if __name__ == "__main__":
    main()
