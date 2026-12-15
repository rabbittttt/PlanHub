"""Advise the Windows preview operator on A, without running an older delivery."""
import hashlib
import importlib.metadata as metadata
import importlib.util
import json
import platform
import re
import sys
from email.message import Message
from email.parser import BytesHeaderParser
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

# As in check-windows-runtime.py, -I excludes this script's directory.
spec = importlib.util.spec_from_file_location("runtime_requirements", Path(__file__).with_name("runtime_requirements.py"))
deps = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deps)

FOLDER = re.compile(r"planhub-\d{8}-\d{6}-\d{3}")
SUMMARY = "runtime/python/runtime.json"
METADATA = re.compile(r"runtime/python/Lib/site-packages/[\w.+-]+\.dist-info/METADATA")


def read_json(file):
    return json.loads(file.read_text(encoding="utf-8-sig"))


def checked_file(folder, manifest, name):
    file = folder / name
    if file.resolve() != file:
        raise ValueError(f"参考包路径含链接 {file}")
    data = file.read_bytes()
    if hashlib.sha256(data).hexdigest() != manifest["files"][name]:
        raise ValueError(f"参考包文件校验失败 {name}")
    return data


def environment(folder, manifest):
    # The packaging interpreter may have many more packages than actually
    # travelled to B. Read only the bundled inventory and wheel headers.
    record = {"folder": folder.name}
    if "runtime/python/python.exe" not in manifest["files"]:
        return record
    summary = json.loads(checked_file(folder, manifest, SUMMARY))
    if (summary.get("schemaVersion") != 1 or summary.get("platform") != "win32-x64"
            or summary.get("applicationRootEnvironment") != "PLANHUB_PYTHON_APP_ROOT"):
        raise ValueError("参考包的 Python 环境清单不适用")
    packages = {}
    for name in manifest["files"]:
        if not METADATA.fullmatch(name):
            continue
        header = BytesHeaderParser().parsebytes(checked_file(folder, manifest, name))
        key = deps.canonicalize_name(header["Name"])
        if key in summary["distributions"] and header["Version"] == summary["distributions"][key]:
            packages[key] = {"requires": header.get_all("Requires-Dist", []),
                             "extras": header.get_all("Provides-Extra", []),
                             "python": header.get("Requires-Python")}
    return {**record, "python": summary["pythonVersion"], "versions": summary["distributions"], "packages": packages}


def check_requirements(runtime, file):
    if not runtime.get("python"):
        raise deps.RequirementError("参考 0 包没有 Python 环境")
    if runtime["python"] != platform.python_version():
        raise ValueError("A 的 Python 版本与参考环境不同，无法准确核对条件依赖")

    def lookup(name):
        if name not in runtime["versions"]:
            raise metadata.PackageNotFoundError(name)
        package = runtime["packages"].get(name)
        if package is None:
            raise ValueError(f"参考环境缺少 {name} 的依赖说明")
        headers = Message()
        if package["python"]:
            headers["Requires-Python"] = package["python"]
        for extra in package["extras"]:
            headers["Provides-Extra"] = extra
        return SimpleNamespace(version=runtime["versions"][name], metadata=headers, requires=package["requires"])

    try:
        requirements = deps.requirements_from_files([file])
    except deps.RequirementError as error:
        raise ValueError(f"无法离线解析 requirements.txt，{error}") from error
    deps.resolve_distributions(requirements, lookup, runtime["python"])


def find_previous_packages(folder, reference):
    # First run after upgrading the publisher. Older complete packages already
    # contain the inventory, even though they did not create a local record.
    for old in sorted(folder.parent.iterdir(), reverse=True):
        if old == folder or not FOLDER.fullmatch(old.name) or not old.is_dir() or old.resolve() != old:
            continue
        file = old / "delivery.json"
        if not file.is_file() or file.resolve() != file:
            continue
        manifest = read_json(file)
        if (manifest.get("schemaVersion") != 2 or manifest.get("complete") is not True
                or manifest.get("platform") != "windows/amd64+linux/amd64"):
            continue
        reference.setdefault("program", {"folder": old.name, "contract": manifest["contractHash"]})
        if manifest.get("runtimeMode", "included") == "included":
            reference["runtime"] = environment(old, manifest)
            break


def recommend(folder, manifest, reference):
    runtime, program = reference.get("runtime"), reference.get("program")
    changed = not manifest["complete"] and program and program["contract"] != manifest["contractHash"]
    lines = []
    if program and not manifest["complete"]:
        lines.append(f"参考整套程序 {program['folder']}")
    if changed:
        lines.append("启用的应用或启动配置有变化，不能只更新所选应用。")
    if not runtime:
        lines.append("无法判断是否需要重打 0 包。A 没有旧 0 包或环境记录。")
        if changed:
            lines.append("环境可复用时请选 1，否则选 0。")
        return "\n".join(lines)
    lines.append(f"参考 Windows 环境 {runtime['folder']}（请确认 B 保留了这个 0 包）")
    failed = unknown = False
    for app in manifest["applications"]:
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", app):
            raise ValueError("应用编号无效")
        release = folder / "releases" / app
        if read_json(release / "app-release.json")["type"] != "service":
            continue
        try:
            check_requirements(runtime, release / "payload/requirements.txt")
        except deps.RequirementError as error:
            failed = True
            detail = str(error).replace("Python is missing dependency: ", "缺少 Python 依赖 ")
            lines.append(f"{app} 依赖不兼容，{detail}")
        except ValueError as error:
            unknown = True
            lines.append(f"{app} 无法判断，{error}")
    if failed:
        lines.append("请先在 A 核对并补齐上述应用依赖，再选 0 重打含环境整包。")
    elif changed:
        lines.append("请选 1 重打全部程序，再查看整套依赖检查结果。")
    elif unknown:
        lines.append("请以 B 的 preview.cmd 预检为准。")
    else:
        lines.append("本次应用的依赖符合参考环境，可沿用当前打包方式。确认 B 版本后复制本次版本文件夹。")
    return "\n".join(lines)


def advise(folder, cache):
    manifest = read_json(folder / "delivery.json")
    included = manifest["runtimeMode"] == "included"
    saved = read_json(cache) if not included and cache.exists() else {"schemaVersion": 1}
    if saved["schemaVersion"] != 1:
        raise ValueError("打包记录版本不适用")
    reference = saved.copy()
    if included:
        reference["runtime"] = environment(folder, manifest)
    elif not reference.get("runtime"):
        find_previous_packages(folder, reference)
    if manifest["complete"]:
        reference["program"] = {"folder": folder.name, "contract": manifest["contractHash"]}
    advice = ("本次 0 包已包含 Windows 运行环境。" if included
              else recommend(folder, manifest, reference))
    # A failed local cache write must never hide a dependency warning or
    # invalidate a successful build. Never write inside the delivery itself.
    if reference != saved:
        try:
            cache.parent.mkdir(exist_ok=True)
            with TemporaryDirectory(dir=cache.parent) as directory:
                temp = Path(directory) / cache.name
                temp.write_text(json.dumps(reference), encoding="utf-8")
                temp.replace(cache)
            if included:
                advice += "已记录本次环境和启动配置，供下次打包核对。"
        except OSError as error:
            advice += f"\n未能保存 A 的打包记录，请保留原包。{error}"
    return advice


if __name__ == "__main__":
    try:
        print(advise(Path(sys.argv[1]).resolve(), Path(sys.argv[2])))
    except Exception as error:
        print(f"无法完成 Windows 试运行核对，请在 B 用 preview.cmd 验证。原因 {error}")
