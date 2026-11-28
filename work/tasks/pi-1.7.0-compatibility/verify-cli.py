"""Offline Pi 1.7.0 CLI acceptance on Windows. Requires pywinpty and plugin dependencies."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time

from winpty import Backend, PtyProcess


HERE = Path(__file__).resolve().parent
PLUGINS = HERE.parents[2] / "work" / "scripts" / "pi"
TOKEN = "offline-osc-fixture"
OSC = re.compile(r"\x1b\]7577;([^\x1b]+)\x1b\\")


def write_json(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(value), encoding="utf-8")


def jsonl(file):
    return [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()] if file.exists() else []


def extension(name):
    return str(PLUGINS / name / "extensions" / "index.ts")


def profile_files(agent):
    return (
        agent / "pi-image-generation" / "auth.json",
        agent / "pi-video-generation" / "model.json",
        agent / "pi-notification" / "config.json",
    )


def seed_profile(agent, name):
    image, video, notify = profile_files(agent)
    write_json(agent / "settings.json", {"theme": "dark"})
    write_json(image, {"version": 1, "keys": {"qwen": f"image-{name}"}})
    config = json.loads((PLUGINS / "pi-video-generation" / "model.json").read_text(encoding="utf-8"))
    config["providers"][0].update(baseUrl=f"https://video-{name}.example.test", apiKey=f"video-{name}")
    write_json(video, config)
    write_json(notify, {
        "version": 1, "enabled": name == "a", "channels": ["debug"],
        "providers": [{"id": "debug", "type": "debug"}],
        "api": {"enabled": name == "a", "url": "https://notify-a.example.test/messages",
                "headers": {"Authorization": "Bearer fixture-notify"}, "maxRetries": 0},
    })


class Terminal:
    def __init__(self, command, cwd, env):
        self.process = PtyProcess.spawn(command, cwd=str(cwd), env=env, dimensions=(42, 150), backend=Backend.ConPTY)
        self.chunks = queue.Queue()
        self.output = ""
        self.cursor = 0
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        try:
            while True:
                self.chunks.put(self.process.read(4096))
        except (EOFError, ConnectionAbortedError):
            self.chunks.put(None)

    def wait(self, predicate, label):
        deadline = time.monotonic() + 35
        while not predicate():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"Timeout waiting for {label}: {self.output[-2500:]!r}")
            try:
                chunk = self.chunks.get(timeout=min(remaining, 0.1))
            except queue.Empty:
                continue
            if chunk is None:
                self.chunks.put(None)
                if predicate():
                    return
                raise AssertionError(f"Terminal ended before {label}: {self.output[-2500:]!r}")
            self.output += chunk

    def see(self, text):
        self.wait(lambda: text in self.output[self.cursor:], text)
        self.cursor = self.output.index(text, self.cursor) + len(text)

    def send(self, text):
        self.process.write(text)

    def quit(self):
        self.send("\x04")
        self.wait(lambda: not self.process.isalive(), "normal CLI exit")
        assert self.process.exitstatus == 0, self.process.exitstatus
        while True:
            chunk = self.chunks.get(timeout=10)
            if chunk is None:
                break
            self.output += chunk

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.process.close(force=True)


def rpc(base, cwd, env, args, commands):
    messages = []
    with subprocess.Popen([*base, "--mode", "rpc", *args], cwd=cwd, env=env, encoding="utf-8",
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        lines = queue.Queue()

        def read_stdout():
            for line in process.stdout:
                lines.put(line)
            lines.put(None)

        threading.Thread(target=read_stdout, daemon=True).start()
        try:
            for i, command in enumerate(commands):
                request = {"type": "prompt", "message": command} if isinstance(command, str) else command
                process.stdin.write(json.dumps({"id": str(i), **request}) + "\n")
                process.stdin.flush()
                deadline = time.monotonic() + 35
                while True:
                    line = lines.get(timeout=max(0, deadline - time.monotonic()))
                    assert line is not None, (command, messages)
                    item = json.loads(line)
                    messages.append(item)
                    if item.get("type") == "response" and item.get("id") == str(i):
                        assert item.get("success") and not item.get("data", {}).get("cancelled"), (command, item)
                        break
            process.stdin.close()
            assert process.wait(timeout=10) == 0
        finally:
            if process.poll() is None:
                process.kill()
    assert not any(item.get("type") == "agent_start" for item in messages), messages
    return "\n".join(item["message"] for item in messages
                     if item.get("type") == "extension_ui_request" and item.get("method") == "notify")


def decode_frame(frame):
    payload, mac = frame.rsplit(":mac=", 1)
    assert hashlib.sha256(f"{payload}:{TOKEN}".encode()).hexdigest() == mac
    return dict(field.split("=", 1) for field in payload.split(":"))


def verify(sdk, root):
    home = root / "home"
    project = root / "project"
    agent, fallback, default = root / "profile a", root / "profile b", home / ".pi" / "agent"
    for folder in (home, project, root / "appdata", root / "localappdata", root / "codex"):
        folder.mkdir()
    for folder, name in ((agent, "a"), (fallback, "b"), (default, "default")):
        seed_profile(folder, name)
    sentinel_paths = (*profile_files(fallback), *profile_files(default))
    sentinels = {file: file.read_bytes() for file in sentinel_paths}
    attempts, requests, profile_access = (root / f"{name}.log" for name in ("network", "requests", "profile-access"))
    context, probe, notify, api = (root / f"{name}.jsonl" for name in ("context", "probe", "notify", "api"))
    for file in (attempts, requests, profile_access):
        file.touch()
    env = {k: v for k, v in os.environ.items() if k.upper() in
           {"PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "OS", "SYSTEMDRIVE", "PROGRAMFILES", "PROGRAMFILES(X86)"}}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(root / "appdata"),
               LOCALAPPDATA=str(root / "localappdata"), TEMP=str(root), TMP=str(root),
               PI_OFFLINE="1", PI_SKIP_VERSION_CHECK="1", COMPAT_PROFILE="a",
               PI_OFFLINE_ATTEMPTS=str(attempts), COMPAT_REQUESTS=str(requests), CODEX_HOME=str(root / "codex"),
               COMPAT_CONTEXT_LOG=str(context), PROBE_LOG=str(probe), PI_NOTIFY_LOG_FILE=str(notify), COMPAT_API_LOG=str(api),
               COMPAT_PROFILE_ATTEMPTS=str(profile_access),
               COMPAT_FORBIDDEN_PROFILE_FILES=json.dumps([str(file) for file in sentinel_paths]))
    node = shutil.which("node")
    assert node
    base = [node, "--require", str(PLUGINS / "pi-edit-fallback/test/offline-guard.cjs"),
            "--require", str(PLUGINS / "pi-notification/test/fixtures/isolate-keyring.cjs"),
            "--require", str(HERE / "fixtures.cjs"), str(sdk.parent / "bundle/cli.js")]
    version = subprocess.check_output([*base, "--version"], cwd=project, env=env, encoding="utf-8").strip()
    assert version == "1.7.0", version
    packages = sdk.parents[2]
    for name in ("pi-coding-agent", "pi-ai", "pi-tui"):
        actual = json.loads((packages / name / "package.json").read_text(encoding="utf-8"))["version"]
        assert actual == version, (name, actual)
    print(f"Pi CLI {version}: {base[-1]} (SDK, Pi AI, Pi TUI {version})", flush=True)
    fake = str(PLUGINS / "pi-notification/test/fixtures/probe-ext.ts")
    safe = ["--approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-tools", "-e", fake]
    model = ["--model", "probe-fake/fake-model"]
    profile = ["--agent-dir", str(agent)]
    media = ["-e", extension("pi-image-generation"), "-e", extension("pi-video-generation")]
    notification = ["-e", extension("pi-notification")]
    video_command = "/video t2v --model happyhorse-1.1-t2v -- offline fixture"
    media_args = [*safe, *model, *media, "--no-session"]
    text = rpc(base, project, {**env, "COMPAT_VIDEO_FAIL": "1"}, [*profile, *media_args],
               ["/image wan -- offline fixture", "/video config", video_command])
    assert "Saved 1 image(s)" in text and str(profile_files(agent)[1]) in text and "HTTP 503" in text, text
    assert len(list((project / ".pi/generated-images").glob("*.png"))) == 1
    task_store = project / ".pi/generated-videos/.tasks.json"
    assert [task["taskId"] for task in json.loads(task_store.read_text())["tasks"]] == ["fixture-task"]
    before = requests.read_text().count("POST https://video-a.")
    text = rpc(base, project, {**env, "PI_CODING_AGENT_DIR": str(fallback)}, [*profile, *media_args],
               ["/video tasks", "/video resume fixture-task"])
    assert "fixture-task" in text and "Saved video:" in text and "file:///" in text and "\x1b" not in text, text
    assert not task_store.exists() and len(list(task_store.parent.glob("*.mp4"))) == 1
    assert requests.read_text().count("POST https://video-a.") == before == 1
    legacy = {**env, "PI_CODING_AGENT_DIR": str(fallback), "COMPAT_PROFILE": "b",
              "COMPAT_FORBIDDEN_PROFILE_FILES": json.dumps([str(file) for file in (*profile_files(agent), *profile_files(default))])}
    text = rpc(base, project, legacy, [*media_args, *notification],
               ["/image wan -- offline fixture", "/video config", video_command, "/notify"])
    assert all(value in text for value in ("Saved 1 image(s)", "Saved video:", str(profile_files(fallback)[1]),
                                           str(profile_files(fallback)[2]), "通知已暂停")), text
    print("PASS RPC: --agent-dir and legacy variable, credential sentinels, download failure and cross-process /video resume", flush=True)

    usage = [*safe, *model, "--no-session", "-e", extension("pi-usage-openai")]
    token = base64.urlsafe_b64encode(json.dumps({"exp": 1, "https://api.openai.com/auth": {
        "chatgpt_account_id": "offline-account"}}).encode()).decode().rstrip("=")
    auth = root / "codex/auth.json"
    write_json(auth, {"auth_mode": "chatgpt", "tokens": {"access_token": f"header.{token}.signature",
               "refresh_token": "fixture-old-refresh", "account_id": "offline-account"}})
    usage_replies = rpc(base, project, env, [*profile, *usage],
                        ["/usage-openai", {"type": "new_session"}, "/usage-openai"])
    assert usage_replies.lower().count("plus") == 2, usage_replies
    assert json.loads(auth.read_text())["tokens"]["refresh_token"] == "fixture-rotated-refresh"
    assert requests.read_text().count("POST https://auth.openai.com/oauth/token") == 1
    rejection = rpc(base, project, {**env, "COMPAT_USAGE_FAIL": "1"}, [*profile, *usage], ["/usage-openai"])
    assert "请求过于频繁（429）" in rejection and "fixture-rotated-refresh" not in rejection, rejection
    print("PASS RPC: /usage-openai registration, rotation persisted before query, new_session, 429 handled", flush=True)

    interactive = [*profile, *safe, *model, *media, *notification, "--no-session"]
    image, video, settings = profile_files(agent)
    with Terminal([*base, *interactive], project, {**env, "PI_CODING_AGENT_DIR": str(fallback)}) as terminal:
        terminal.see("probe-fake")
        terminal.send("/image --settings\r")
        terminal.see("图片账户设置")
        terminal.send("\x1b[B\r")
        terminal.see("设置或替换图片 API Key")
        terminal.send("\r")
        terminal.see("Qwen Token Plan CN API Key")
        terminal.send("image-written\r")
        terminal.see("→ Yes")
        terminal.send("\r")
        terminal.wait(lambda: json.loads(image.read_text())["keys"]["qwen"] == "image-written", "image credential saved")
        terminal.send("/video config\r")
        terminal.see("Video configuration")
        terminal.send("\x1b[B\r")
        terminal.see("API Key for Qwen Token Plan")
        terminal.send("video-written\r")
        terminal.wait(lambda: json.loads(video.read_text())["providers"][0]["apiKey"] == "video-written", "video credential saved")
        terminal.send("/notify\r")
        terminal.see("通知总开关")
        terminal.send("\r\x13")
        terminal.wait(lambda: json.loads(settings.read_text())["enabled"] is False, "notification default saved")
        terminal.send("\x1b")
        terminal.wait(lambda: any(r.get("event") == "notify_settings_closed" for r in jsonl(notify)), "notification settings closed")
        terminal.quit()
    assert {file: file.read_bytes() for file in sentinels} == sentinels
    print("PASS ConPTY: profile A image key, video key and notification defaults written; fallback/default unchanged", flush=True)

    seed_profile(agent, "a")
    notify.unlink(missing_ok=True)
    api.unlink(missing_ok=True)
    osc_args = [*profile, *safe, *model, *notification, "-e", str(HERE / "context-probe.ts")]
    with Terminal([*base, *osc_args, "--no-notify"], project, {**env, "OSC7577_TOKEN": TOKEN}) as terminal:
        terminal.see("probe-fake")
        terminal.send("offline resume fixture\r")
        terminal.wait(lambda: any(r.get("ev") == "settled_exit" for r in jsonl(probe)), "mock model settled")
        terminal.wait(lambda: any(":argv=" in f for f in OSC.findall(terminal.output)), "OSC 7577 report")
        report = decode_frame(next(f for f in OSC.findall(terminal.output) if ":argv=" in f))
        argv = [base64.b64decode(arg).decode() for arg in report["argv"].split(",")]
        assert Path(base64.b64decode(report["cwd"]).decode()) == project
        assert argv[0] == "pi" and "--no-notify" not in argv and "--no-tools" in argv and "--session" in argv, argv
        assert Path(argv[argv.index("--agent-dir") + 1]) == agent
        assert argv.count("-e") == 3 and argv[argv.index("-e") + 1] == fake
        shell_cmd = 'node -e "console.log(\'compat-output-\'.repeat(1000))"'
        for label, prefix in (("before", ""), ("excluded", "!!"), ("included", "!")):
            if prefix:
                terminal.send(f"{prefix}{shell_cmd}\r")
                terminal.wait(lambda: any(r.get("message", {}).get("role") == "bashExecution" and
                              bool(r["message"].get("excludeFromContext")) == (prefix == "!!")
                              for session in (agent / "sessions").rglob("*.jsonl") for r in jsonl(session)),
                              f"{prefix} result persisted")
            terminal.send(f"/compat-context {label}\r")
            terminal.wait(lambda: any(r["label"] == label for r in jsonl(context)), label)
        counts = [r["usage"]["tokens"] for r in jsonl(context)]
        assert counts[0] > 0 and counts[0] == counts[1] and counts[2] > counts[1] + 1000, counts
        terminal.quit()
        assert any(decode_frame(f).get("clear") == "1" for f in OSC.findall(terminal.output))
    assert jsonl(api) == []
    rows = jsonl(notify)
    assert any(r.get("event") == "plugin_session_start" and r["silenced"] for r in rows)
    assert not any(r.get("event") == "delivery" for r in rows)
    print(f"PASS ConPTY: real !! does not count, real ! does ({counts}); signed OSC omits --no-notify", flush=True)

    # Simulate terminal relaunch using the exact captured arguments, never as shell text.
    for args, quiet in ((argv[1:], False), ([*argv[1:], "--no-notify"], True)):
        notify.unlink()
        api.unlink(missing_ok=True)
        result = subprocess.run([*base, *args, *model, "-p", "resumed offline fixture"], cwd=project, env=env,
                                encoding="utf-8", capture_output=True, check=True, timeout=45)
        assert "OK" in result.stdout
        rows = jsonl(notify)
        assert any(r.get("event") == "plugin_session_start" and r["silenced"] == quiet for r in rows)
        assert sum(r.get("event") == "delivery" and r.get("kind") == "run_completed" for r in rows) == (0 if quiet else 1)
        assert sum(r.get("type") == "run.settled" for r in jsonl(api)) == (0 if quiet else 1)
    assert {file: file.read_bytes() for file in sentinels} == sentinels
    assert not profile_access.read_text(), profile_access.read_text()
    assert not attempts.read_text(), attempts.read_text()
    print("PASS captured argv relaunch: debug and mock API reactivate; explicit flag suppresses both")
    print("PASS zero denied network calls and zero reads of protected profile files")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sdk", type=Path, help="Pi 1.7.0 pi-coding-agent/dist/index.js")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="pi-17-cli-") as tmp:
        verify(args.sdk.resolve(), Path(tmp))
