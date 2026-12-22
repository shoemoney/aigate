#!/usr/bin/env python3
"""Runs on one box: put the shared T3 launchers, Tina config and provider entries in place.

Only the instances named in providers.json are written. Every other provider, preference and
favorite on the box stays as it is. T3 reloads settings.json by itself, so nothing restarts.
"""
import json, os, shutil, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.expanduser("~")
CHECK = "--check" in sys.argv
AIGATE, TINA, T3 = f"{HOME}/.claude/aigate", f"{HOME}/.config/t3-tina/opencode", f"{HOME}/.t3"
SETTINGS = f"{T3}/userdata/settings.json"
changes = []


def put(path, data, mode=0o644):
    if os.path.exists(path) and open(path, "rb").read() == data and os.stat(path).st_mode & 0o777 == mode:
        return
    changes.append(path.replace(HOME, "~"))
    if CHECK:
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.islink(path):
        os.unlink(path)
    with open(path + ".tmp", "wb") as f:
        f.write(data)
    os.chmod(path + ".tmp", mode)
    os.replace(path + ".tmp", path)


def save(settings):
    with open(SETTINGS + ".tmp", "w") as f:
        json.dump(settings, f, indent=2)
    os.chmod(SETTINGS + ".tmp", os.stat(SETTINGS).st_mode & 0o777)
    os.replace(SETTINGS + ".tmp", SETTINGS)


def found(name):
    places = ("/opt/homebrew/bin", "/usr/local/bin", f"{HOME}/.local/bin", f"{HOME}/.opencode/bin")
    return any(os.access(f"{p}/{name}", os.X_OK) for p in places)


def expand(value):
    if isinstance(value, dict):
        return {k: expand(v) for k, v in value.items()}
    return HOME + value[1:] if isinstance(value, str) and value.startswith("~/") else value


def main():
    if not os.path.exists(SETTINGS):
        print("no T3 settings here")
        return 1
    for name in ("t3-tina.sh", "t3-tina-slim.py", "t3-kimi-cli.sh", "t3-antigravity/agy"):
        put(f"{AIGATE}/{name}", open(f"{HERE}/launchers/{name}", "rb").read(), 0o755)
    tina = json.load(open(f"{HERE}/tina-opencode.json"))
    cua = f"{HOME}/.local/bin/cua-driver-lite"
    if os.path.exists(cua):
        tina["mcp"] = {"cua-driver": {"type": "local", "command": [cua], "enabled": True}}
    # The persona file reaches some boxes on its own. Use it where it exists; the work laptop has none on purpose.
    if os.path.exists(f"{HOME}/.config/opencode/agents/Tina.md"):
        for agent in tina["agent"].values():
            agent["prompt"] = "{file:~/.config/opencode/agents/Tina.md}"
    put(f"{TINA}/opencode.json", (json.dumps(tina, indent=2) + "\n").encode())
    put(f"{TINA}/tina.md", open(f"{HERE}/tina.md", "rb").read())
    registry = f"{T3}/caches/acp-registry/registry.json"
    if not os.path.exists(registry):
        put(registry, open(f"{HERE}/registry.json", "rb").read())

    spec = json.load(open(f"{HERE}/providers.json"))
    settings = json.load(open(SETTINGS))
    before = json.dumps(settings, sort_keys=True)
    instances = settings.setdefault("providerInstances", {})
    replaced = []
    for key, want in spec["instances"].items():
        want = expand(want)
        names = [key, *want.pop("aliases", [])]
        key = next((n for n in names if n in instances), key)
        have = instances.get(key, {})
        if have and have.get("driver") != want["driver"]:
            replaced.append(key)
            have = {}
        config = {**have.get("config", {}), **want.pop("config")}
        instances[key] = {"environment": [], **have, **want, "config": config}
    prefs = settings.setdefault("providerModelPreferences", {})
    for key, value in spec["modelPreferences"].items():
        prefs.setdefault(key, value)
    seen, favorites = set(), []
    for fav in settings.get("favorites") or []:
        fav = {**fav, "model": spec["renamedFavorites"].get(fav.get("model"), fav.get("model"))}
        if (fav.get("provider"), fav["model"]) not in seen:
            seen.add((fav.get("provider"), fav["model"]))
            favorites.append(fav)
    if favorites:
        settings["favorites"] = favorites

    if json.dumps(settings, sort_keys=True) != before:
        changes.append("~/.t3/userdata/settings.json")
        if not CHECK:
            shutil.copy2(SETTINGS, f"{SETTINGS}.bak-t3-sync-{time.strftime('%Y%m%dT%H%M%S')}")
            if replaced:
                # T3 keeps a replaced instance's old models unless it sees the instance disappear first.
                without = {**settings, "providerInstances": {k: v for k, v in instances.items() if k not in replaced}}
                save(without)
                time.sleep(3)
                for key in replaced:
                    if os.path.exists(f"{T3}/caches/{key}.json"):
                        os.unlink(f"{T3}/caches/{key}.json")
            save(settings)
    missing = [b for b in ("opencode", "agy", "kimi") if not found(b)]
    print(("would change: " if CHECK else "changed: ") + ", ".join(changes) if changes else "in sync")
    if missing:
        print("missing CLI: " + ", ".join(missing))
    return 0


sys.exit(main())
