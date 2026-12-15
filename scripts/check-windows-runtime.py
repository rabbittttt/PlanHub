"""Check installed runtime metadata against new immutable application requirements.

No application imports, pip operations, installs, or network requests are used.
"""
from __future__ import annotations

import argparse
import importlib.metadata as metadata
import importlib.util
import json
from pathlib import Path
import platform
import sys

# Isolated Python (-I / python._pth) does not add the launcher directory to sys.path.
_spec = importlib.util.spec_from_file_location("runtime_requirements", Path(__file__).with_name("runtime_requirements.py"))
_deps = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_deps)
Requirement = _deps.Requirement
RuntimeCompatibilityError = _deps.RequirementError
requirements_from_files = _deps.requirements_from_files


def check_distributions(requirements, lookup=metadata.distribution, python_version=None):
    selected = _deps.resolve_distributions(requirements, lookup, python_version)
    return {name: distribution.version for name, distribution in sorted(selected.items())}


def check_releases(files, lookup=metadata.distribution):
    # Keep the combined dependency check. Only on failure, trace the same
    # error back to an individual release, including indirect requirements.
    try:
        return check_distributions(requirements_from_files(files), lookup)
    except RuntimeCompatibilityError as failure:
        for file in files:
            try:
                check_distributions(requirements_from_files([file]), lookup)
            except RuntimeCompatibilityError as detail:
                if str(detail) == str(failure):
                    raise RuntimeCompatibilityError(f"{failure} (required by {file})") from failure
        raise


def check_runtime(directory):
    summary = json.loads((directory / "runtime.json").read_text(encoding="utf-8-sig"))
    if sys.platform != "win32" or platform.machine().upper() not in {"AMD64", "X86_64"} or sys.maxsize <= 2**32 or platform.python_implementation() != "CPython" or sys.version_info < (3, 11):
        raise RuntimeCompatibilityError("Selected runtime requires Windows x64 CPython 3.11 or newer")
    if summary.get("schemaVersion") != 1 or summary.get("platform") != "win32-x64" or summary.get("implementation") != "CPython" or summary.get("executable") != "python.exe" or summary.get("pythonVersion") != platform.python_version() or summary.get("applicationRootEnvironment") != "PLANHUB_PYTHON_APP_ROOT":
        raise RuntimeCompatibilityError("Selected Python runtime metadata or worker bootstrap is incompatible")
    if Path(sys.executable).resolve() != (directory / "python.exe").resolve():
        raise RuntimeCompatibilityError("The selected bundled Python was not used")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", required=True, type=Path)
    parser.add_argument("--requirements", action="append", default=[], type=Path)
    arguments = parser.parse_args()
    try:
        check_runtime(arguments.runtime)
        distributions = check_releases(arguments.requirements)
        print(json.dumps({"compatible": True, "pythonVersion": platform.python_version(), "distributions": distributions}))
        return 0
    except Exception as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
