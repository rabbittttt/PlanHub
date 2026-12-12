"""Offline requirement parsing and installed dependency resolution for both Windows tools."""
import importlib.metadata as metadata
import platform
import re

try:
    from packaging.requirements import Requirement
    from packaging.specifiers import SpecifierSet
    from packaging.utils import canonicalize_name
except ImportError:
    try:
        from pip._vendor.packaging.requirements import Requirement
        from pip._vendor.packaging.specifiers import SpecifierSet
        from pip._vendor.packaging.utils import canonicalize_name
    except ImportError:
        raise SystemExit("Python requires packaging (or pip) to check offline dependencies")


class RequirementError(Exception):
    pass


def requirements_from_files(files):
    requirements = []
    for file in files:
        continuation = ""
        for line in file.read_text(encoding="utf-8-sig").splitlines():
            text = re.split(r"\s+#", line.strip(), maxsplit=1)[0].strip()
            if not text or text.startswith("#"):
                continue
            if text.endswith("\\"):
                continuation += text[:-1] + " "
                continue
            text, continuation = continuation + text, ""
            try:
                requirement = Requirement(text)
            except Exception as error:
                raise RequirementError(f"Unsupported requirement in {file.name}: {text}") from error
            if requirement.url:
                raise RequirementError(f"URL requirements cannot be checked offline: {requirement.name}")
            if requirement.marker is None or requirement.marker.evaluate({"extra": ""}):
                requirements.append(requirement)
        if continuation:
            raise RequirementError(f"Unfinished requirement line in {file.name}")
    return requirements


def resolve_distributions(requirements, lookup=metadata.distribution, python_version=None):
    python_version = python_version or platform.python_version()
    selected, extras, processed = {}, {}, {}
    pending = list(requirements)
    while pending:
        requirement = pending.pop()
        name = canonicalize_name(requirement.name)
        if requirement.url:
            raise RequirementError(f"URL dependency cannot be checked offline: {name}")
        if name not in selected:
            try:
                selected[name] = lookup(name)
            except metadata.PackageNotFoundError as error:
                raise RequirementError(f"Python is missing dependency: {name}") from error
        distribution = selected[name]
        if not requirement.specifier.contains(distribution.version, prereleases=True):
            raise RequirementError(f"Python has {name} {distribution.version}; required {requirement.specifier}")
        python_rule = distribution.metadata.get("Requires-Python")
        try:
            supported = not python_rule or SpecifierSet(python_rule).contains(python_version, prereleases=True)
        except ValueError as error:
            raise RequirementError(f"Invalid Requires-Python metadata for {name}: {python_rule}") from error
        if not supported:
            raise RequirementError(f"{name} does not support the Python version")
        requested = {canonicalize_name(extra) for extra in requirement.extras}
        available = {canonicalize_name(extra) for extra in distribution.metadata.get_all("Provides-Extra", [])}
        if not requested <= available:
            raise RequirementError(f"Installed {name} does not provide extras: {', '.join(sorted(requested - available))}")
        extras.setdefault(name, set()).update(requested)
        context = frozenset(extras[name])
        if processed.get(name) == context:
            continue
        processed[name] = context
        for declaration in distribution.requires or []:
            try:
                dependency = Requirement(declaration)
            except Exception as error:
                raise RequirementError(f"Unsupported installed dependency declaration for {name}: {declaration}") from error
            if dependency.marker is None or any(dependency.marker.evaluate({"extra": extra}) for extra in {"", *context}):
                pending.append(dependency)
    return selected
