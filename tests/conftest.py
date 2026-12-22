"""Keep CLI and daemon defaults away from the developer's real profile."""

import tempfile
from pathlib import Path

import pytest


def pytest_configure(config):
    # Paths in uni_dl.config are bound at import time, before fixtures run.
    profile = tempfile.TemporaryDirectory(prefix="uni-dl-pytest-")
    config.add_cleanup(profile.cleanup)
    env = pytest.MonkeyPatch()
    config.add_cleanup(env.undo)
    for key in ("HOME", "USERPROFILE", "XDG_DATA_HOME"):
        env.setenv(key, profile.name)
    from uni_dl.config import CONFIG_DIR, HISTORY_FILE

    if not all(path.is_relative_to(Path(profile.name)) for path in (CONFIG_DIR, HISTORY_FILE)):
        raise pytest.UsageError("uni_dl was imported before the test profile was isolated")
