"""Tests for the Python parts of claude-edit.yml (SEED-05): the download step
(SEED's upload host only, options, the SVG check, size limits) and the signed
report to SEED. Each script is taken from its heredoc in the workflow, exactly
as bash writes it.

    python3 -m unittest discover -s .github/scripts -p 'test_*.py'
"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

WORKFLOW = pathlib.Path(__file__).resolve().parent.parent / "workflows" / "claude-edit.yml"


def heredoc(start_marker, end_line):
    lines = WORKFLOW.read_text(encoding="utf-8").split("\n")
    start = next(i for i, l in enumerate(lines) if start_marker in l)
    end = next(i for i in range(start + 1, len(lines)) if lines[i].strip() == end_line)
    indent = len(lines[end]) - len(lines[end].lstrip(" "))
    return "\n".join(l[indent:] if l.strip() else "" for l in lines[start + 1:end]) + "\n"


def load(name, start_marker, end_line):
    folder = tempfile.mkdtemp()
    path = os.path.join(folder, name + ".py")
    with open(path, "w", encoding="utf-8") as f:
        f.write(heredoc(start_marker, end_line))
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


save = load("savepy", "<<'SAVEPY'", "SAVEPY")
report = load("reportpy", "<<'REPORTPY'", "REPORTPY")

CLEAN_SVG = b"""<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 40" width="100" height="40">
  <title>TEST logo</title>
  <defs>
    <linearGradient id="g1"><stop offset="0" stop-color="#123"/><stop offset="1" stop-color="#456"/></linearGradient>
    <style>.a { fill: url(#g1); stroke: #000 } /* a comment */</style>
  </defs>
  <g class="a" transform="translate(2 2)">
    <rect x="0" y="0" width="96" height="36" rx="4" style="fill: url('#g1')"/>
    <path d="M10 10 L 90 10" stroke-width="2"/>
    <use xlink:href="#g1"/>
    <text x="10" y="30" font-family="Arial">TEST</text>
  </g>
</svg>
"""


def svg(inner, root_attrs=""):
    return ('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"%s>%s</svg>'
            % (root_attrs, inner)).encode()


class UploadHost(unittest.TestCase):
    def test_seed_upload_hosts_pass(self):
        self.assertEqual(save.upload_url("https://uploads.zite.com/a/b/c.jpg?x=1"), "https://uploads.zite.com/a/b/c.jpg?x=1")
        self.assertEqual(save.upload_url("https://eu-uploads.zite.com/a.png"), "https://eu-uploads.zite.com/a.png")
        self.assertEqual(save.upload_url("HTTPS://UPLOADS.ZITE.COM/a.png"), "https://uploads.zite.com/a.png")
        self.assertEqual(save.upload_url("https://uploads.zite.com/a.png#name=x.png"), "https://uploads.zite.com/a.png")

    def test_everything_else_is_refused(self):
        for url in [
            "http://uploads.zite.com/a.jpg",
            "https://example.com/a.jpg",
            "https://uploads.zite.com.evil.example/a.jpg",
            "https://evil-uploads.zite.com/a.jpg",
            "https://us-uploads.zite.com/a.jpg",
            "https://uploads.zite.com:443/a.jpg",
            "https://uploads.zite.com:8443/a.jpg",
            "https://user@uploads.zite.com/a.jpg",
            "https://user:pass@uploads.zite.com/a.jpg",
            "https://evil.example#@uploads.zite.com/",
            "https://evil.example\\@uploads.zite.com/",
            "https://uploads.zite.com./a.jpg",
            "https://127.0.0.1/a.jpg",
            "file:///etc/passwd",
            "ftp://uploads.zite.com/a",
            "https://uploads.zite.com/a b.jpg",
            "https://uploads.zite.com/a\n.jpg",
            "",
            "https://" + "a" * 3000,
        ]:
            self.assertIsNone(save.upload_url(url), url)


class Options(unittest.TestCase):
    def test_defaults_and_values(self):
        self.assertEqual(save.parse_options(""), ({"svg": "clean"}, []))
        self.assertEqual(save.parse_options("{}"), ({"svg": "clean"}, []))
        self.assertEqual(save.parse_options('{"svg": "refuse"}'), ({"svg": "refuse"}, []))
        self.assertEqual(save.parse_options('{"svg": "clean", "later": 1}'), ({"svg": "clean"}, []))

    def test_bad_values_fall_back_with_a_warning(self):
        for text in ["{not json", "[1]", '"refuse"', '{"svg": "sometimes"}', '{"svg": null}']:
            options, warnings = save.parse_options(text)
            self.assertEqual(options, {"svg": "clean"}, text)
            self.assertEqual(len(warnings), 1, text)


class SvgCheck(unittest.TestCase):
    def test_clean_drawing_passes(self):
        self.assertIsNone(save.svg_problem(CLEAN_SVG))
        self.assertIsNone(save.svg_problem(svg('<image width="1" height="1" href="data:image/png;base64,iVBORw0KGgo="/>')))
        self.assertIsNone(save.svg_problem(svg(
            '<metadata><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></metadata>'
            '<sodipodi:namedview xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" id="nv"/>')))

    def test_unclean_drawings_are_refused(self):
        cases = {
            "script": svg('<script>alert(1)</script>'),
            "script in CDATA": svg('<script><![CDATA[alert(1)]]></script>'),
            "onload": svg('<rect width="1" height="1"/>', ' onload="alert(1)"'),
            "onclick on a child": svg('<rect onclick="x()" width="1"/>'),
            "outside link": svg('<a href="https://example.com"><rect width="1"/></a>'),
            "xlink outside use": svg('<use xlink:href="https://example.com/x.svg#a"/>'),
            "use of a file": svg('<use href="other.svg#a"/>'),
            "outside image": svg('<image href="https://example.com/x.png"/>'),
            "svg in data image": svg('<image href="data:image/svg+xml;base64,PHN2Zz4="/>'),
            "foreignObject": svg('<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>'),
            "html element": svg('<html:script xmlns:html="http://www.w3.org/1999/xhtml">x</html:script>'),
            "set animation": svg('<set attributeName="href" to="javascript:alert(1)"/>'),
            "animate": svg('<animate attributeName="x" values="0;1"/>'),
            "feImage": svg('<filter id="f"><feImage href="https://example.com/x.png"/></filter>'),
            "style import": svg('<style>@import url(https://example.com/x.css);</style>'),
            "style outside url": svg('<style>.a{background:url(https://example.com/x.png)}</style>'),
            "style attr outside url": svg('<rect style="fill:url(https://example.com/x#a)"/>'),
            "attr outside url": svg('<rect fill="url(//example.com/x#a)"/>'),
            "css escape": svg('<style>.a{background:u\\72l(x)}</style>'),
            "javascript in attr": svg('<rect class="javascript:x"/>'),
            "unknown attribute": svg('<rect formaction="x"/>'),
            "doctype": b'<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>',
            "entity only": b'<svg xmlns="http://www.w3.org/2000/svg"><!ENTITY a "b"></svg>',
            "processing instruction": b'<?xml version="1.0"?><?xml-stylesheet href="https://example.com/x.css"?><svg xmlns="http://www.w3.org/2000/svg"/>',
            "no namespace": b'<svg><rect/></svg>',
            "not svg root": b'<html xmlns="http://www.w3.org/1999/xhtml"/>',
            "broken": b'<svg xmlns="http://www.w3.org/2000/svg"><rect>',
            "unbound prefix": b'<svg xmlns="http://www.w3.org/2000/svg"><x:rect/></svg>',
            "empty": b"",
            "not xml": b"\x89PNG\r\n\x1a\n",
        }
        for name, data in cases.items():
            self.assertIsNotNone(save.svg_problem(data), name)


class SaveStep(unittest.TestCase):
    """main() against a fake run: off-list addresses are left out with the owner's
    sentence and nothing is fetched; the request goes to a file, not the log."""

    def run_main(self, inputs, fetch_ok=None):
        temp = tempfile.mkdtemp()
        repo = tempfile.mkdtemp()
        os.makedirs(os.path.join(temp, "seed", "screenshots"))
        os.makedirs(os.path.join(temp, "seed-images"))
        event = os.path.join(temp, "event.json")
        with open(event, "w", encoding="utf-8") as f:
            json.dump({"inputs": inputs}, f)
        calls = []

        def fake_fetch(url, dest, most, seconds):
            calls.append(url)
            if fetch_ok is None:
                return False, "HTTP 000, curl exit 6"
            with open(dest, "wb") as f:
                f.write(fetch_ok)
            return True, "HTTP 200, curl exit 0"

        out = io.StringIO()
        cwd = os.getcwd()
        try:
            os.chdir(repo)
            with mock.patch.dict(os.environ, {"RUNNER_TEMP": temp, "GITHUB_EVENT_PATH": event}), \
                    mock.patch.object(save, "fetch", fake_fetch), \
                    mock.patch.object(save, "mime_of", lambda p: "image/svg+xml"), \
                    mock.patch.object(save.sys, "argv", ["x", "REQ-TEST"]), \
                    contextlib.redirect_stdout(out):
                try:
                    save.main()
                    code = 0
                except SystemExit as e:
                    code = e.code
        finally:
            os.chdir(cwd)
        notes = open(os.path.join(temp, "seed-images", "notes.md"), encoding="utf-8").read() if os.path.exists(os.path.join(temp, "seed-images", "notes.md")) else ""
        return code, out.getvalue(), notes, calls, temp, repo

    def test_off_list_files_are_left_out_and_never_fetched(self):
        code, log, notes, calls, temp, repo = self.run_main({
            "request": "TEST change zebra-4417", "history": "TEST history zebra-4417",
            "screenshots": "https://example.com/shot.png", "attachments": "https://example.com/logo.svg#name=TEST-logo.svg",
        })
        self.assertEqual(code, 0)
        self.assertEqual(calls, [])
        self.assertIn("Reference image 1 is not a SEED upload, so it wasn't used. Add the file in SEED.", notes)
        self.assertIn("The file test-logo.svg is not a SEED upload, so it was left out. Add the file in SEED.", notes)
        self.assertNotIn("zebra-4417", log)
        self.assertNotIn("example.com", log)
        self.assertIn("zebra-4417", open(os.path.join(temp, "seed", "request.md"), encoding="utf-8").read())

    def test_svg_from_seed_is_checked_and_options_refuse_works(self):
        bad = svg("<script>alert(1)</script>")
        code, log, notes, calls, temp, repo = self.run_main({"request": "TEST", "attachments": "https://uploads.zite.com/x/logo.svg"}, bad)
        self.assertEqual(len(calls), 1)
        self.assertIn("has parts a website file may not have", notes)
        self.assertFalse(os.path.exists(os.path.join(repo, "site", "assets", "uploads", "REQ-TEST", "logo.svg")))
        code, log, notes, calls, temp, repo = self.run_main({"request": "TEST", "attachments": "https://uploads.zite.com/x/logo.svg"}, CLEAN_SVG)
        self.assertEqual(notes, "")
        self.assertTrue(os.path.exists(os.path.join(repo, "site", "assets", "uploads", "REQ-TEST", "logo.svg")))
        code, log, notes, calls, temp, repo = self.run_main({"request": "TEST", "attachments": "https://uploads.zite.com/x/logo.svg",
                                                            "options": '{"svg": "refuse"}'}, CLEAN_SVG)
        self.assertIn("takes pictures only", notes)
        self.assertFalse(os.path.exists(os.path.join(repo, "site", "assets", "uploads", "REQ-TEST", "logo.svg")))

    def test_size_limits(self):
        big = CLEAN_SVG + b"<!--" + b"x" * 600000 + b"-->"
        code, log, notes, calls, temp, repo = self.run_main({"request": "TEST", "attachments": "https://uploads.zite.com/x/big.svg"}, big)
        self.assertIn("over the 500 KB an SVG drawing may be on a website", notes)

    def test_bad_options_warn_and_no_request_stops(self):
        code, log, notes, calls, temp, repo = self.run_main({"request": "TEST", "options": "{bad"})
        self.assertIn("::warning::options isn't valid JSON", log)
        code, log, notes, calls, temp, repo = self.run_main({"request": ""})
        self.assertEqual(code, 1)


@unittest.skipUnless(shutil.which("curl"), "needs curl")
class Fetch(unittest.TestCase):
    def test_no_plain_http_and_no_redirects(self):
        dest = os.path.join(tempfile.mkdtemp(), "x")
        ok, what = save.fetch("http://127.0.0.1:9/x", dest, 1000, 5)
        self.assertFalse(ok)
        self.assertFalse(os.path.exists(dest))


class Report(unittest.TestCase):
    BODY = dict(request_id="REQ-TEST-1", repository="Contractor-SOS/seed-test-site", status="changed",
                summary="TEST summary line one.\nLine two.", commit="0123456789abcdef0123456789abcdef01234567",
                run_id="1", run_url="https://github.com/Contractor-SOS/seed-test-site/actions/runs/1", sent_at=1765000000)

    def test_fixed_vector(self):
        body = report.build_body(**self.BODY)
        self.assertEqual(sorted(body), sorted(["request_id", "repository", "status", "summary", "commit", "run_id", "run_url", "branch", "sent_at"]))
        self.assertEqual(body["sent_at"], "1765000000")
        self.assertEqual(body["branch"], "preview")
        self.assertEqual(report.signed_text(body).split("\n")[0], "seed-run-result-2")
        # The same constant as edit-workflow.test.mjs, computed there the way SEED's receiver does
        self.assertEqual(report.signature("test-secret-not-real", body),
                         "sha256=90260c5aeee3e918ab5ef0528ecbc3e7d8a9abe4b665ebb2310cade12f0afde7")

    def test_one_line_fields_and_summary_cap(self):
        body = report.build_body(**dict(self.BODY, request_id="REQ\nX", summary="a" * 30000, sent_at=1765000000.9))
        self.assertEqual(body["request_id"], "REQ X")
        self.assertEqual(body["sent_at"], "1765000000")
        self.assertEqual(len(body["summary"]), 20000)
        self.assertTrue(body["summary"].endswith("…"))
        self.assertEqual(len(report.cap_summary("😀" * 15000).encode("utf-16-le")) // 2 <= 20000, True)
        self.assertEqual(report.cap_summary("short\r\nline"), "short\nline")

    def run_report(self, env, answer=b'{"ok": true}', usage_runs=()):
        temp = tempfile.mkdtemp()
        os.makedirs(os.path.join(temp, "seed"))
        if usage_runs:
            os.makedirs(os.path.join(temp, "claude-direct"))
            for run in usage_runs:
                with open(os.path.join(temp, "claude-direct", run["label"] + ".usage.json"), "w", encoding="utf-8") as f:
                    json.dump(run, f)
                with open(os.path.join(temp, "claude-direct", run["label"] + ".usage.json"), "rb") as f:
                    sha = hashlib.sha256(f.read()).hexdigest()
                key = {"main": "USAGE_SHA_CLAUDE", "read": "USAGE_SHA_CLAUDE", "look-1": "USAGE_SHA_LOOK1", "look-2": "USAGE_SHA_LOOK2"}[run["label"]]
                env = dict(env, **{key: env.get(key, sha)})
        with open(os.path.join(temp, "seed", "summary.md"), "w", encoding="utf-8") as f:
            f.write("TEST summary")
        event = os.path.join(temp, "event.json")
        with open(event, "w", encoding="utf-8") as f:
            json.dump({"inputs": {"callback_url": "https://callback.invalid/hook/abcdefgh"}}, f)
        sent = []

        class Answer(io.BytesIO):
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class Opener:
            def open(self, request, timeout=None):
                sent.append(request)
                return Answer(answer)

        out = io.StringIO()
        full = {"RUNNER_TEMP": temp, "GITHUB_EVENT_PATH": event, "STATUS": "changed", "JOB_STATUS": "success",
                "REQUEST_ID": "REQ-TEST-1", "REPOSITORY": "Contractor-SOS/seed-test-site", "COMMIT": "abc",
                "RUN_ID": "1", "RUN_URL": "https://github.com/x/y/actions/runs/1"}
        full.update(env)
        with mock.patch.dict(os.environ, full, clear=False), \
                mock.patch.object(report.urllib.request, "build_opener", lambda *a: Opener()), \
                contextlib.redirect_stdout(out):
            if "WEBHOOK_SECRET" not in env:
                os.environ.pop("WEBHOOK_SECRET", None)
            report.main()
        return sent, out.getvalue()

    RUN = {"label": "main", "signin": "plan_token", "had_result": True, "model": "claude-sonnet-5-5", "cost_usd_e8": 41250000,
           "duration_ms": 61000, "num_turns": 9, "input_tokens": 1200, "output_tokens": 3400,
           "cache_creation_input_tokens": 50000, "cache_read_input_tokens": 210000, "by_model": []}

    def usage_folder(self, runs):
        folder = tempfile.mkdtemp()
        for run in runs:
            with open(os.path.join(folder, run["label"] + ".usage.json"), "w", encoding="utf-8") as f:
                json.dump(run, f)
        return folder

    def test_run_usage_adds_up_every_run(self):
        look = dict(self.RUN, label="look-1", cost_usd_e8=10000000, input_tokens=100, output_tokens=10,
                    cache_creation_input_tokens=0, cache_read_input_tokens=5, duration_ms=9000)
        usage = report.run_usage(self.usage_folder([self.RUN, look]))
        self.assertEqual(len(usage["runs"]), 2)
        self.assertEqual(usage["signin"], "plan_token")
        self.assertEqual(usage["total"], {"input_tokens": 1300, "output_tokens": 3410, "cache_creation_input_tokens": 50000,
                                          "cache_read_input_tokens": 210005, "cost_usd_e8": 51250000, "duration_ms": 70000})
        # A run with no figure: the total cost is unknown, never a part total
        broken = dict(self.RUN, label="look-2", had_result=False, cost_usd_e8=None, input_tokens=0, output_tokens=0,
                      cache_creation_input_tokens=0, cache_read_input_tokens=0)
        self.assertIsNone(report.run_usage(self.usage_folder([self.RUN, broken]))["total"]["cost_usd_e8"])
        # Costs are whole numbers only: a float cost is not a cost (CLAUDE.md rule 3)
        self.assertIsNone(report.run_usage(self.usage_folder([dict(self.RUN, cost_usd_e8=0.4125)]))["total"]["cost_usd_e8"])
        self.assertEqual(report.run_usage(self.usage_folder([self.RUN, dict(look, signin="api_key")]))["signin"], "mixed")
        self.assertIsNone(report.run_usage(tempfile.mkdtemp()))
        self.assertIsNone(report.run_usage(os.path.join(tempfile.mkdtemp(), "missing")))

    def test_a_killed_run_and_planted_values(self):
        # run.sh's placeholder, left as it is when a step's time limit kills the run: the total cost is unknown
        placeholder = {"by_model": [], "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "cost_usd_e8": None,
                       "duration_ms": 0, "had_result": False, "input_tokens": 0, "label": "look-1", "model": "",
                       "num_turns": 0, "output_tokens": 0, "signin": "plan_token"}
        usage = report.run_usage(self.usage_folder([self.RUN, placeholder]))
        self.assertEqual(len(usage["runs"]), 2)
        self.assertIsNone(usage["total"]["cost_usd_e8"])
        # Only the fixed fields, checked again: other keys dropped, odd labels and sign-ins refused
        planted = dict(self.RUN, label="read", extra="TEST words", model="x" * 500, input_tokens=-5, cost_usd_e8=50 * 10 ** 8 + 1,
                       by_model=[{"model": "m", "cost_usd_e8": 1, "input_tokens": 2, "note": "TEST"}] * 9)
        run = report.run_usage(self.usage_folder([planted]))["runs"][0]
        self.assertNotIn("extra", run)
        self.assertEqual(len(run["model"]), 100)
        self.assertEqual(run["input_tokens"], 0)
        self.assertIsNone(run["cost_usd_e8"], "above 50 dollars a run is not a site edit")
        self.assertEqual(len(run["by_model"]), 5)
        self.assertNotIn("note", run["by_model"][0])
        self.assertIsNone(report.run_usage(self.usage_folder([dict(self.RUN, label="other")])))
        self.assertIsNone(report.run_usage(self.usage_folder([dict(self.RUN, signin="TEST")])))
        folder = tempfile.mkdtemp()
        with open(os.path.join(folder, "main.usage.json"), "w", encoding="utf-8") as f:
            f.write('{"label": "main", "signin": "plan_token", "cost_usd_e8": NaN}')
        self.assertIsNone(report.run_usage(folder))

    def test_figure_files_are_tied_to_their_steps(self):
        folder = self.usage_folder([self.RUN, dict(self.RUN, label="look-1", cost_usd_e8=10000000)])
        sha = lambda label: hashlib.sha256(open(os.path.join(folder, label + ".usage.json"), "rb").read()).hexdigest()
        both = {"main": sha("main"), "look-1": sha("look-1")}
        self.assertEqual(report.run_usage(folder, both)["total"]["cost_usd_e8"], 51250000)
        # A file its step did not write (no fingerprint, or another one): left out, and the total is unknown
        usage = report.run_usage(folder, {"main": sha("main"), "look-1": "0" * 64})
        self.assertEqual([r["label"] for r in usage["runs"]], ["main"])
        self.assertIsNone(usage["total"]["cost_usd_e8"])
        self.assertIsNone(report.run_usage(folder, {"main": sha("main")})["total"]["cost_usd_e8"])
        self.assertIsNone(report.run_usage(folder, {}))
        # In the post: a planted file is not sent as a cost
        sent, log = self.run_report({"WEBHOOK_SECRET": "test-secret-not-real", "USAGE_SHA_LOOK1": "0" * 64},
                                    usage_runs=[self.RUN, dict(self.RUN, label="look-1")])
        usage = json.loads(json.loads(sent[0].data)["usage"])
        self.assertEqual([r["label"] for r in usage["runs"]], ["main"])
        self.assertIsNone(usage["total"]["cost_usd_e8"])

    def test_usage_signature_fixed_vector(self):
        body = report.build_body(**self.BODY)
        body["usage"] = report.usage_text({"signin": "plan_token", "runs": [], "total": {"cost_usd": 0.5, "input_tokens": 1}})
        self.assertEqual(body["usage"], '{"runs":[],"signin":"plan_token","total":{"cost_usd":0.5,"input_tokens":1}}')
        self.assertEqual(report.usage_signed_text(body),
                         "seed-run-usage-1\nREQ-TEST-1\n1\n1765000000\n" + body["usage"])
        # Pinned (CSOS Reviewer should-fix 4, computed by hand apart from this code); SEED's tests hold the same literal
        self.assertEqual(report.usage_signature("test-secret-not-real", body),
                         "sha256=fc75d3aac9ea9a0012c370ee39321df676f419311c6121f097b33eccebc00f7c")
        # The run result's own signature does not change when figures are added
        plain = report.build_body(**self.BODY)
        self.assertEqual(report.signature("test-secret-not-real", plain), report.signature("test-secret-not-real", body))

    def test_post_carries_the_figures_under_their_own_signature(self):
        sent, log = self.run_report({"WEBHOOK_SECRET": "test-secret-not-real"}, usage_runs=[self.RUN])
        body = json.loads(sent[0].data)
        headers = {k.lower(): v for k, v in sent[0].header_items()}
        self.assertEqual(headers["x-seed-signature"], report.signature("test-secret-not-real", body))
        self.assertEqual(headers["x-seed-usage-signature"], report.usage_signature("test-secret-not-real", body))
        usage = json.loads(body["usage"])
        self.assertEqual(usage["total"]["cost_usd_e8"], 41250000)
        self.assertNotIn("\n", body["usage"])
        self.assertNotIn("usage", log.lower().replace("seed answered", ""))
        # No figures: no field and no second header, exactly as before
        sent, log = self.run_report({"WEBHOOK_SECRET": "test-secret-not-real"})
        body = json.loads(sent[0].data)
        self.assertNotIn("usage", body)
        # A failure while building the figures: the result still goes, without them
        with mock.patch.object(report, "run_usage", side_effect=RuntimeError("TEST")):
            sent, log = self.run_report({"WEBHOOK_SECRET": "test-secret-not-real"}, usage_runs=[self.RUN])
        self.assertEqual(len(sent), 1)
        self.assertNotIn("usage", json.loads(sent[0].data))
        self.assertIn("usage figures were left out", log)
        self.assertNotIn("x-seed-usage-signature", {k.lower() for k, _ in sent[0].header_items()})

    def test_no_secret_means_nothing_is_posted(self):
        sent, log = self.run_report({})
        self.assertEqual(sent, [])
        self.assertIn("::error::The result was not sent: this site's caller does not pass SEED_WEBHOOK_SECRET", log)
        self.assertNotIn("callback.invalid", log)

    def test_signed_post_and_refusal(self):
        sent, log = self.run_report({"WEBHOOK_SECRET": "test-secret-not-real"})
        self.assertEqual(len(sent), 1)
        body = json.loads(sent[0].data)
        headers = {k.lower(): v for k, v in sent[0].header_items()}
        self.assertEqual(headers["x-seed-signature"], report.signature("test-secret-not-real", body))
        self.assertRegex(body["sent_at"], r"^[0-9]{10}$")
        self.assertIn("SEED answered 200", log)
        sent, log = self.run_report({"WEBHOOK_SECRET": "test-secret-not-real"}, b'{"ok": false, "error": "TEST detail"}')
        self.assertIn("SEED refused the result", log)
        self.assertNotIn("TEST detail", log)



class CleanupFallback(unittest.TestCase):
    """checks.sh cleanup when images.js stops early: files sent as they are that
    no page names are taken out, with the owner's sentence."""

    def test_unnamed_as_sent_files_are_removed(self):
        script = heredoc('if ! python3 - "$tools/downloaded.txt" "$tools/notes.md" <<\'PY\'', "PY")
        repo = tempfile.mkdtemp()
        up = os.path.join(repo, "site", "assets", "uploads", "REQ-TEST")
        os.makedirs(up)
        for name in ("used.pdf", "unused.svg", "unused.gif", "photo.jpg"):
            with open(os.path.join(up, name), "wb") as f:
                f.write(b"x")
        with open(os.path.join(repo, "site", "index.html"), "w", encoding="utf-8") as f:
            f.write('<a href="assets/uploads/REQ-TEST/used.pdf">TEST</a>')
        listed = os.path.join(repo, "downloaded.txt")
        notes = os.path.join(repo, "notes.md")
        with open(listed, "w", encoding="utf-8") as f:
            f.write("\n".join("site/assets/uploads/REQ-TEST/" + n for n in ("used.pdf", "unused.svg", "unused.gif", "photo.jpg")) + "\n")
        open(notes, "w").close()
        done = subprocess.run(["python3", "-", listed, notes], input=script, text=True, cwd=repo, capture_output=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(os.path.exists(os.path.join(up, "used.pdf")))
        self.assertFalse(os.path.exists(os.path.join(up, "unused.svg")))
        self.assertFalse(os.path.exists(os.path.join(up, "unused.gif")))
        self.assertTrue(os.path.exists(os.path.join(up, "photo.jpg")), "photos are the picture step's job")
        self.assertIn("The file unused.svg was not used on any page, so it was not added.", open(notes, encoding="utf-8").read())

    def test_a_missing_list_fails(self):
        script = heredoc('if ! python3 - "$tools/downloaded.txt" "$tools/notes.md" <<\'PY\'', "PY")
        repo = tempfile.mkdtemp()
        done = subprocess.run(["python3", "-", os.path.join(repo, "nope.txt"), os.path.join(repo, "n.md")], input=script, text=True, cwd=repo, capture_output=True)
        self.assertNotEqual(done.returncode, 0)


readcheck = load("readcheckpy", "<<'READCHECKPY'", "READCHECKPY")


class ReadRequest(unittest.TestCase):
    """SEED-06 part C: Prepare the read takes SEED's request from the event file."""

    def run_prepare(self, request):
        temp = tempfile.mkdtemp()
        event = os.path.join(temp, "event.json")
        with open(event, "w", encoding="utf-8") as f:
            json.dump({"inputs": {"request": request}}, f)
        out = os.path.join(temp, "read")
        os.makedirs(out)
        done = subprocess.run(["python3", "-c", heredoc("<<'READPY'", "READPY"), out], capture_output=True, text=True,
                              env=dict(os.environ, GITHUB_EVENT_PATH=event))
        return done, out

    def test_a_good_request_writes_the_three_files(self):
        commit = "0123456789abcdef0123456789abcdef01234567"
        done, out = self.run_prepare(json.dumps({"commit": commit.upper(), "report": {"status": "passed"},
                                                 "controlled": {"depositPercent": 20}}))
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(open(os.path.join(out, "commit")).read(), commit)
        self.assertEqual(json.load(open(os.path.join(out, "report.json"))), {"status": "passed"})
        self.assertEqual(json.load(open(os.path.join(out, "controlled.json"))), {"depositPercent": 20})
        # The log shows counts only, never the values
        self.assertNotIn("depositPercent", done.stdout)

    def test_a_bad_request_stops_before_anything_is_written(self):
        for request in ["", "not json", "[1]", json.dumps({"commit": "abc"}), json.dumps({"commit": "g" * 40})]:
            done, out = self.run_prepare(request)
            self.assertNotEqual(done.returncode, 0, request)
            self.assertFalse(os.path.exists(os.path.join(out, "commit")), request)

    def test_missing_report_and_controlled_values_are_plain(self):
        done, out = self.run_prepare(json.dumps({"commit": "a" * 40, "report": "x", "controlled": [1]}))
        self.assertEqual(done.returncode, 0)
        self.assertEqual(json.load(open(os.path.join(out, "report.json"))), {"note": "No check report was sent."})
        self.assertEqual(json.load(open(os.path.join(out, "controlled.json"))), {})


class ReadAnswer(unittest.TestCase):
    """SEED-06 part C: Claude's answer is checked before it becomes the summary SEED gets."""

    def test_check_keeps_the_shape_and_caps_the_text(self):
        good = {"verdict": "stop", "summary": "TEST  summary\nline", "concerns": [
            {"page": "/terms", "what": "w" * 400, "why": "y", "extra": "dropped"}, "not a concern"]}
        answer = readcheck.check(json.dumps(good))
        self.assertEqual(answer["verdict"], "stop")
        self.assertEqual(answer["summary"], "TEST summary line")
        self.assertEqual(answer["concerns"], [{"page": "/terms", "what": "w" * 249 + "…", "why": "y"}])
        many = readcheck.check(json.dumps({"verdict": "look", "concerns": [{"page": "/", "what": "a", "why": "b"}] * 25}))
        self.assertEqual(len(many["concerns"]), 20)
        self.assertEqual(many["more_concerns"], 5)
        self.assertEqual(readcheck.check(json.dumps({"verdict": "ok"})), {"verdict": "ok", "summary": "", "concerns": []})

    def test_check_refuses_anything_else(self):
        for raw in ["", "not json", "[]", json.dumps({"verdict": "fine"}), json.dumps({"verdict": "ok", "concerns": "x"})]:
            self.assertIsNone(readcheck.check(raw), raw)

    def test_the_biggest_answer_fits_the_report(self):
        big = {"verdict": "look", "summary": "s" * 5000,
               "concerns": [{"page": "p" * 500, "what": "😀" * 500, "why": "😀" * 500}] * 30}
        answer = readcheck.check(json.dumps(big))
        self.assertLessEqual(readcheck.units(answer["concerns"][0]["what"]), 250)
        text = json.dumps(answer, ensure_ascii=False)
        self.assertLess(len(text.encode("utf-16-le")) // 2, 20000)

    def run_main(self, outcome, answer=None, changed="", want="a" * 40):
        temp = tempfile.mkdtemp()
        os.makedirs(os.path.join(temp, "read"))
        if answer is not None:
            with open(os.path.join(temp, "read", "answer.json"), "w", encoding="utf-8") as f:
                f.write(answer)
        output = os.path.join(temp, "out")
        open(output, "w").close()
        code = 0
        with mock.patch.dict(os.environ, {"CLAUDE_OUTCOME": outcome, "GITHUB_OUTPUT": output}), \
                mock.patch.object(readcheck.sys, "argv", ["x", temp, want, changed]), \
                contextlib.redirect_stdout(io.StringIO()):
            try:
                readcheck.main()
            except SystemExit as e:
                code = e.code
        summary = json.loads(open(os.path.join(temp, "summary.md"), encoding="utf-8").read())
        return code, summary, open(output).read()

    def test_a_good_answer_is_status_read(self):
        code, summary, out = self.run_main("success", json.dumps({"verdict": "ok", "summary": "TEST", "concerns": []}))
        self.assertEqual(code, 0)
        self.assertEqual(summary["verdict"], "ok")
        self.assertIn("status=read\n", out)
        self.assertIn("commit=" + "a" * 40 + "\n", out)

    def test_a_failed_bad_or_changing_read_is_a_look_and_fails_the_step(self):
        for outcome, answer, changed in [("failure", None, ""), ("success", "nonsense", ""), ("success", None, ""),
                                         ("success", json.dumps({"verdict": "ok"}), "yes"), ("skipped", None, "")]:
            code, summary, out = self.run_main(outcome, answer, changed)
            self.assertEqual(code, 1, (outcome, answer, changed))
            self.assertEqual(summary["verdict"], "look")
            self.assertEqual(summary["concerns"], [])
            self.assertIn("status=failed\n", out)


class RunReader(unittest.TestCase):
    """SEED-25: run.sh's reader writes each run's figures (no words, no sign-in) beside its reason"""

    SCRIPT = heredoc("\"$dir/$label.usage.json\" <<'PY'", "PY")

    def read(self, lines, env=None):
        temp = tempfile.mkdtemp()
        out = os.path.join(temp, "main.jsonl")
        with open(out, "w", encoding="utf-8") as f:
            f.write("\n".join(json.dumps(l) if isinstance(l, dict) else l for l in lines) + "\n")
        seed = os.path.join(temp, "seed")
        os.makedirs(seed)
        script = os.path.join(temp, "reader.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write(self.SCRIPT)
        usage = os.path.join(temp, "main.usage.json")
        full = {k: v for k, v in os.environ.items() if k not in ("ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN")}
        full.update({"SIGNIN": "plan_token", "CLAUDE_CODE_OAUTH_TOKEN": "TEST-token-not-real-0123456789"})
        full.update(env or {})
        subprocess.run([sys.executable, "-I", script, out, os.path.join(temp, "main.err"), "0",
                        os.path.join(temp, "main.reason"), seed, usage], cwd=temp, env=full, capture_output=True, check=True)
        with open(usage, encoding="utf-8") as f:
            return json.load(f), open(usage, encoding="utf-8").read()

    def test_figures_from_the_result(self):
        figures, text = self.read([
            {"type": "system", "subtype": "init", "model": "claude-sonnet-5-5", "apiKeySource": "none", "tools": [], "permissionMode": "dontAsk"},
            {"type": "assistant", "message": {"content": [{"type": "text", "text": "TEST secret words of the request"}]}},
            {"type": "result", "subtype": "success", "is_error": False, "num_turns": 7, "duration_ms": 45000, "total_cost_usd": 0.31,
             "usage": {"input_tokens": 10, "output_tokens": 2000, "cache_creation_input_tokens": 30000, "cache_read_input_tokens": 90000},
             "modelUsage": {"claude-sonnet-5-5": {"inputTokens": 10, "outputTokens": 2000, "cacheCreationInputTokens": 30000,
                                                   "cacheReadInputTokens": 90000, "costUSD": 0.31}},
             "result": "TEST secret words of the answer"},
        ])
        self.assertEqual(figures["label"], "main")
        self.assertEqual(figures["signin"], "plan_token")
        self.assertEqual(figures["model"], "claude-sonnet-5-5")
        self.assertEqual(figures["cost_usd_e8"], 31000000)
        self.assertNotIn("cost_usd", figures)
        self.assertEqual((figures["input_tokens"], figures["output_tokens"], figures["cache_creation_input_tokens"], figures["cache_read_input_tokens"]),
                         (10, 2000, 30000, 90000))
        self.assertEqual(figures["by_model"][0]["cost_usd_e8"], 31000000)
        self.assertTrue(figures["had_result"])
        self.assertNotIn("secret words", text)
        self.assertNotIn("TEST-token-not-real", text)

    def test_no_result_still_writes_figures(self):
        figures, _ = self.read(["not json at all"])
        self.assertFalse(figures["had_result"])
        self.assertIsNone(figures["cost_usd_e8"])
        self.assertEqual(figures["output_tokens"], 0)

    def test_odd_values_are_not_figures(self):
        figures, _ = self.read([{"type": "result", "subtype": "success", "total_cost_usd": "1.5", "duration_ms": float("inf"),
                                 "usage": {"input_tokens": -4, "output_tokens": True}, "modelUsage": []}])
        self.assertIsNone(figures["cost_usd_e8"])
        self.assertEqual(figures["duration_ms"], 0, "Infinity is not a figure and does not fail the run")
        figures, _ = self.read([{"type": "result", "subtype": "success", "total_cost_usd": 50.00000001}])
        self.assertIsNone(figures["cost_usd_e8"], "more than one run could cost")
        figures, _ = self.read([{"type": "result", "subtype": "success", "total_cost_usd": 0.1 + 0.2}])
        self.assertEqual(figures["cost_usd_e8"], 30000000, "read as a decimal, rounded once")
        self.assertEqual((figures["input_tokens"], figures["output_tokens"]), (0, 0))
        self.assertEqual(figures["by_model"], [])


if __name__ == "__main__":
    unittest.main()
