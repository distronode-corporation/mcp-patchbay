#!/usr/bin/env python3

# SPDX-FileCopyrightText: Distronode Corporation
#
# SPDX-License-Identifier: Apache-2.0

"""write-gate: an example Claude Code hook that asks once per session before a tool call whose
input names a configured "write identity" (an account, a bot user, a production project...).

It runs on two hook events:

* PreToolUse:  if the tool input mentions a write identity and nothing has been approved for that
               identity in this session yet, return permissionDecision "ask".
* PostToolUse: when such a call actually ran (so the person approved it), remember that for the
               session, so later calls are not asked again.

Tool names behind mcp-patchbay are normalised so one rule covers both forms:
``mcp__patchbay__<server>__<tool>`` becomes ``mcp__<server>__<tool>``. The split is on the FIRST
``__`` after ``mcp__patchbay__``; server names never contain ``__`` or end with ``_``, while tool
names may contain ``___``. A patchbay name that cannot be parsed always gets "ask".

Standard library only. Configure it with a JSON file (see write-gate.example.json):

    {"identities": ["deploy-bot@example.com"], "tools": ["mcp__example-remote__*"]}

``tools`` is optional (fnmatch patterns on the normalised name); without it every tool is checked.
"""
from __future__ import annotations

import argparse
import contextlib
import fnmatch
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import tempfile
from typing import Any, Iterable, Iterator, Optional

PATCHBAY_PREFIX = "mcp__patchbay__"
# The patchbay's own tools have no server segment (Patchbay.ownTools in src/server.js).
PATCHBAY_OWN_TOOLS = {"servers", "enable", "enable_confirm", "disable", "restart", "info"}
_SEGMENT = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def normalize_tool_name(name: str) -> Optional[str]:
    """Maps a patchbay tool name to the direct form; returns None if it cannot be parsed.

    Non-patchbay names are returned unchanged.
    """
    if not name.startswith(PATCHBAY_PREFIX):
        return name
    rest = name[len(PATCHBAY_PREFIX):]
    if rest in PATCHBAY_OWN_TOOLS:
        return name
    idx = rest.find("__")
    if idx <= 0:
        return None
    server, tool = rest[:idx], rest[idx + 2:]
    if not tool or not _SEGMENT.match(server) or server.endswith("_"):
        return None
    return f"mcp__{server}__{tool}"


def _strings(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for k, v in value.items():
            yield str(k)
            yield from _strings(v)
    elif isinstance(value, (list, tuple)):
        for v in value:
            yield from _strings(v)
    elif value is not None:
        yield str(value)


def named_identities(tool_input: Any, identities: Iterable[str]) -> list[str]:
    """The configured identities that appear (case-insensitively) anywhere in the tool input."""
    haystack = "\n".join(_strings(tool_input)).lower()
    return [i for i in identities if i and i.lower() in haystack]


def load_config(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        cfg = json.load(f)
    if not isinstance(cfg, dict):
        raise ValueError("config: must be a JSON object")
    identities = cfg.get("identities")
    if not isinstance(identities, list) or not all(isinstance(i, str) and i for i in identities):
        raise ValueError("config: identities must be a non-empty list of strings")
    tools = cfg.get("tools")
    if tools is not None and (not isinstance(tools, list) or not all(isinstance(t, str) for t in tools)):
        raise ValueError("config: tools must be a list of strings")
    return {"identities": identities, "tools": tools}


def _validate_state_directory(info: os.stat_result) -> None:
    if not stat.S_ISDIR(info.st_mode):
        raise NotADirectoryError("write-gate state path is not a directory")
    if os.name == "posix":
        if info.st_uid != os.geteuid():
            raise PermissionError("write-gate state directory is not owned by the current user")
        if stat.S_IMODE(info.st_mode) & 0o077:
            raise PermissionError("write-gate state directory is accessible by other users")


def _validate_state_file(info: os.stat_result) -> None:
    if not stat.S_ISREG(info.st_mode):
        raise OSError("write-gate state file is not a regular file")
    if os.name == "posix":
        if info.st_uid != os.geteuid():
            raise PermissionError("write-gate state file is not owned by the current user")
        if stat.S_IMODE(info.st_mode) != 0o600:
            raise PermissionError("write-gate state file is not mode 0600")


def state_dir() -> str:
    base = os.environ.get("WRITE_GATE_STATE_DIR")
    if not base:
        if os.name == "posix":
            runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
            if runtime_dir:
                if not os.path.isabs(runtime_dir):
                    raise OSError("XDG_RUNTIME_DIR must be an absolute path")
                flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
                runtime_fd = os.open(runtime_dir, flags)
                try:
                    _validate_state_directory(os.fstat(runtime_fd))
                finally:
                    os.close(runtime_fd)
                base = os.path.join(runtime_dir, "write-gate")
            else:
                base = os.path.join(tempfile.gettempdir(), f"write-gate-{os.geteuid()}")
        else:
            local_app_data = os.environ.get("LOCALAPPDATA")
            if not local_app_data:
                raise OSError("LOCALAPPDATA is required for write-gate state")
            base = os.path.join(local_app_data, "write-gate")
    os.makedirs(base, mode=0o700, exist_ok=True)
    return base


@contextlib.contextmanager
def _open_state_directory() -> Iterator[tuple[str, Optional[int]]]:
    path = state_dir()
    if os.name != "posix":
        if os.path.islink(path) or (hasattr(os.path, "isjunction") and os.path.isjunction(path)):
            raise OSError("write-gate state path is a link")
        _validate_state_directory(os.lstat(path))
        yield path, None
        return

    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    descriptor = os.open(path, flags)
    try:
        _validate_state_directory(os.fstat(descriptor))
        yield path, descriptor
    finally:
        os.close(descriptor)


def _state_name(session_id: str) -> str:
    digest = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:32]
    return f"{digest}.json"


def _open_state_file(path: str, directory_fd: Optional[int], name: str) -> int:
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_CLOEXEC", 0)
    if directory_fd is not None:
        descriptor = os.open(name, flags | os.O_NOFOLLOW, dir_fd=directory_fd)
        try:
            _validate_state_file(os.fstat(descriptor))
        except Exception:
            os.close(descriptor)
            raise
        return descriptor

    full_path = os.path.join(path, name)
    before = os.lstat(full_path)
    _validate_state_file(before)
    descriptor = os.open(full_path, flags)
    try:
        after = os.fstat(descriptor)
        _validate_state_file(after)
        if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
            raise OSError("write-gate state file changed while it was opened")
    except Exception:
        os.close(descriptor)
        raise
    return descriptor


def approved(session_id: str) -> set[str]:
    try:
        with _open_state_directory() as (path, directory_fd):
            descriptor = _open_state_file(path, directory_fd, _state_name(session_id))
            with os.fdopen(descriptor, encoding="utf-8") as f:
                data = json.load(f)
        if not isinstance(data, list) or not all(isinstance(identity, str) for identity in data):
            raise ValueError("write-gate state must be a list of strings")
        return set(data)
    except (OSError, TypeError, ValueError):
        return set()


def _new_state_file(path: str, directory_fd: Optional[int], final_name: str) -> tuple[int, str]:
    if directory_fd is None:
        descriptor, tmp_path = tempfile.mkstemp(prefix=f".{final_name}.", suffix=".tmp", dir=path)
        return descriptor, os.path.basename(tmp_path)

    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    for _ in range(16):
        tmp_name = f".{final_name}.{secrets.token_hex(16)}.tmp"
        try:
            descriptor = os.open(tmp_name, flags, 0o600, dir_fd=directory_fd)
        except FileExistsError:
            continue
        try:
            os.fchmod(descriptor, 0o600)
            return descriptor, tmp_name
        except Exception:
            os.close(descriptor)
            _remove_state_file(path, directory_fd, tmp_name)
            raise
    raise FileExistsError("could not create a unique write-gate state file")


def _remove_state_file(path: str, directory_fd: Optional[int], name: str) -> None:
    try:
        if directory_fd is None:
            os.unlink(os.path.join(path, name))
        else:
            os.unlink(name, dir_fd=directory_fd)
    except FileNotFoundError:
        pass


def remember(session_id: str, identities: Iterable[str]) -> None:
    done = approved(session_id) | {i.lower() for i in identities}
    final_name = _state_name(session_id)
    with _open_state_directory() as (path, directory_fd):
        descriptor: Optional[int] = None
        tmp_name: Optional[str] = None
        try:
            descriptor, tmp_name = _new_state_file(path, directory_fd, final_name)
            stream = os.fdopen(descriptor, "w", encoding="utf-8")
            descriptor = None
            with stream:
                json.dump(sorted(done), stream)
                stream.flush()
                os.fsync(stream.fileno())
            if directory_fd is None:
                os.replace(os.path.join(path, tmp_name), os.path.join(path, final_name))
            else:
                os.replace(tmp_name, final_name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
            tmp_name = None
        finally:
            if descriptor is not None:
                os.close(descriptor)
            if tmp_name is not None:
                _remove_state_file(path, directory_fd, tmp_name)


def ask(reason: str) -> dict:
    return {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "ask",
            "permissionDecisionReason": reason,
        }
    }


def decide(event: dict, config: dict) -> Optional[dict]:
    """Returns the hook output for one event, or None to stay silent."""
    hook = event.get("hook_event_name", "PreToolUse")
    tool_name = str(event.get("tool_name", ""))
    session_id = str(event.get("session_id", ""))
    normalized = normalize_tool_name(tool_name)
    if normalized is None:
        if hook == "PreToolUse":
            return ask(f"write-gate: cannot parse patchbay tool name {tool_name!r}; asking to be safe")
        return None
    patterns = config.get("tools")
    if patterns and not any(fnmatch.fnmatchcase(normalized, p) for p in patterns):
        return None
    hits = named_identities(event.get("tool_input"), config["identities"])
    if not hits:
        return None
    if hook == "PostToolUse":
        if session_id:
            remember(session_id, hits)
        return None
    pending = [h for h in hits if h.lower() not in approved(session_id)] if session_id else hits
    if not pending:
        return None
    return ask(f"write-gate: {normalized} acts as {', '.join(pending)}; confirm once for this session")


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    default = os.environ.get("WRITE_GATE_CONFIG") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "write-gate.json")
    parser.add_argument("--config", default=default)
    args = parser.parse_args(argv)
    try:
        # Hook input is UTF-8 JSON whatever the locale (cp1252 on many Windows systems).
        event = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        if not isinstance(event, dict):
            raise ValueError("event is not an object")
    except ValueError:  # UnicodeDecodeError included
        # Fail closed: we cannot tell what is being called.
        print(json.dumps(ask("write-gate: unreadable hook input; asking to be safe")))
        return 0
    try:
        config = load_config(args.config)
    except (OSError, ValueError) as e:
        if event.get("hook_event_name", "PreToolUse") == "PreToolUse":
            print(json.dumps(ask(f"write-gate: config problem ({e}); asking to be safe")))
        return 0
    try:
        out = decide(event, config)
    except Exception as e:  # a crash exits non-zero, which Claude Code treats as "go ahead"
        if event.get("hook_event_name", "PreToolUse") == "PreToolUse":
            print(json.dumps(ask(f"write-gate: internal error ({type(e).__name__}); asking to be safe")))
        return 0
    if out is not None:
        print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
