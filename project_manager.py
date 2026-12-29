"""Core backend logic for ComfyUI-ProjectManager."""

from __future__ import annotations

from datetime import datetime, timezone
import io
import json
import mimetypes
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any

CONFIG_FILENAME = "project.json"
IMAGE_EXTENSIONS = frozenset(
    {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif"}
)

_INVALID_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)
MAX_PROJECT_NAME_LENGTH = 120
DEFAULT_THUMBNAIL_SIZE = 320
MIN_THUMBNAIL_SIZE = 64
MAX_THUMBNAIL_SIZE = 1024


class ProjectManagerError(Exception):
    """Base error for project operations."""

    def __init__(self, message: str, status: int = 400, extra: dict[str, Any] | None = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.extra = extra or {}


class ValidationError(ProjectManagerError):
    """Raised when a project name or filename fails safety validation."""


class ProjectNotFoundError(ProjectManagerError):
    """Raised when a referenced project does not exist."""

    def __init__(self, message: str = "项目不存在"):
        super().__init__(message, status=404)


class ProjectExistsError(ProjectManagerError):
    """Raised when trying to create or copy onto an existing project."""

    def __init__(self, message: str = "项目已存在"):
        super().__init__(message, status=409)


class ConfirmationRequiredError(ProjectManagerError):
    """Raised when deleting a project directory that contains extra files."""

    def __init__(self, message: str, extra_files: list[str]):
        super().__init__(
            message,
            status=409,
            extra={
                "needs_confirmation": True,
                "extra_files_count": len(extra_files),
                "extra_files_preview": extra_files[:10],
            },
        )


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_wsl() -> bool:
    """Detect Windows Subsystem for Linux."""
    if not sys.platform.startswith("linux"):
        return False
    if os.environ.get("WSL_DISTRO_NAME") or os.environ.get("WSL_INTEROP"):
        return True
    try:
        version_text = Path("/proc/version").read_text(encoding="utf-8", errors="ignore")
        return "microsoft" in version_text.lower()
    except OSError:
        return False


def validate_project_name(name: str) -> str:
    """Validate and normalize a project name to prevent path traversal and invalid FS chars."""
    if not isinstance(name, str):
        raise ValidationError("项目名必须是字符串")

    cleaned = name.strip()
    if not cleaned:
        raise ValidationError("项目名不能为空")

    if len(cleaned) > MAX_PROJECT_NAME_LENGTH:
        raise ValidationError(f"项目名长度不能超过 {MAX_PROJECT_NAME_LENGTH} 个字符")

    if cleaned in {".", ".."} or ".." in cleaned:
        raise ValidationError("项目名不能包含 '..' 路径跳转字符")

    if "/" in cleaned or "\\" in cleaned:
        raise ValidationError("项目名不能包含路径分隔符 '/' 或 '\\'")

    if _INVALID_CHARS_RE.search(cleaned):
        raise ValidationError('项目名不能包含非法字符 (< > : " / \\ | ? * 或控制字符)')

    if cleaned.endswith(".") or cleaned.endswith(" "):
        raise ValidationError("项目名不能以句点或空格结尾")

    stem_upper = cleaned.split(".")[0].upper()
    if stem_upper in _WINDOWS_RESERVED_NAMES:
        raise ValidationError(f"项目名不能使用系统保留名称 '{cleaned}'")

    return cleaned


def validate_filename(filename: str) -> str:
    """Validate a single filename inside a project directory (no subdirectories or traversal)."""
    if not isinstance(filename, str):
        raise ValidationError("文件名必须是字符串")

    cleaned = filename.strip()
    if not cleaned:
        raise ValidationError("文件名不能为空")

    if cleaned in {".", ".."} or "/" in cleaned or "\\" in cleaned or "\x00" in cleaned:
        raise ValidationError("非法文件名")

    if Path(cleaned).name != cleaned:
        raise ValidationError("非法文件名")

    return cleaned


def validate_relative_image_path(rel_path: str) -> str:
    """Validate a relative POSIX path to an image inside a project directory."""
    if not isinstance(rel_path, str):
        raise ValidationError("图片路径必须是字符串")

    cleaned = rel_path.strip().replace("\\", "/")
    if not cleaned or "\x00" in cleaned:
        raise ValidationError("非法图片路径")

    if cleaned.startswith("/") or cleaned.endswith("/"):
        raise ValidationError("非法图片路径")

    parts = cleaned.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ValidationError("非法图片路径")

    if ":" in parts[0]:
        raise ValidationError("非法图片路径")

    return "/".join(parts)


def apply_project_prefix(filename_prefix: str, project_name: str) -> str:
    """Prepend '{project_name}/' to filename_prefix if not already prefixed with '{project_name}/'."""
    safe_name = validate_project_name(project_name)
    normalized = (filename_prefix or "").replace("\\", "/").lstrip("/")
    target_prefix = f"{safe_name}/"

    if normalized.startswith(target_prefix):
        return normalized

    if not normalized:
        return f"{safe_name}/ComfyUI"

    return f"{target_prefix}{normalized}"


def apply_project_prefix_to_prompt(prompt: dict[str, Any], project_name: str) -> int:
    """Mutate a ComfyUI API prompt dict so all nodes with filename_prefix use '{project_name}/'.

    Returns the number of nodes modified.
    """
    safe_name = validate_project_name(project_name)
    modified = 0
    if not isinstance(prompt, dict):
        return 0

    for node_data in prompt.values():
        if not isinstance(node_data, dict):
            continue
        inputs = node_data.get("inputs")
        if not isinstance(inputs, dict):
            continue
        if "filename_prefix" in inputs and isinstance(inputs["filename_prefix"], str):
            original = inputs["filename_prefix"]
            updated = apply_project_prefix(original, safe_name)
            if updated != original:
                inputs["filename_prefix"] = updated
                modified += 1
    return modified


def generate_thumbnail(
    image_path: Path, max_size: int = DEFAULT_THUMBNAIL_SIZE
) -> tuple[bytes, str] | None:
    """Generate a lightweight thumbnail using Pillow if available.

    Returns (bytes, content_type) or None when Pillow is unavailable or decoding fails.
    """
    try:
        from PIL import Image, ImageOps  # type: ignore[import-not-found]
    except ImportError:
        return None

    clamped = max(MIN_THUMBNAIL_SIZE, min(MAX_THUMBNAIL_SIZE, int(max_size)))
    resampling = getattr(Image, "Resampling", Image).LANCZOS

    try:
        with Image.open(image_path) as raw_img:
            img = ImageOps.exif_transpose(raw_img)
            img.thumbnail((clamped, clamped), resampling)

            buf = io.BytesIO()
            try:
                if img.mode not in ("RGB", "RGBA"):
                    img = img.convert("RGBA" if "A" in img.getbands() else "RGB")
                img.save(buf, format="WEBP", quality=82, method=4)
                return buf.getvalue(), "image/webp"
            except Exception:
                buf = io.BytesIO()
                rgb_img = img.convert("RGB")
                rgb_img.save(buf, format="JPEG", quality=82, optimize=True)
                return buf.getvalue(), "image/jpeg"
    except Exception:
        return None


class ProjectManager:
    """Manages ComfyUI project directories inside the output directory."""

    def __init__(self, output_dir: str | Path):
        self.output_dir = Path(output_dir).expanduser().resolve()

    def ensure_output_dir(self) -> Path:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        return self.output_dir

    def _project_dir(self, project_name: str) -> tuple[str, Path]:
        safe_name = validate_project_name(project_name)
        base = self.output_dir.resolve()
        target = (base / safe_name).resolve()
        if target.parent != base:
            raise ValidationError("非法项目路径")
        return safe_name, target

    def _config_path(self, project_dir: Path) -> Path:
        return project_dir / CONFIG_FILENAME

    def _read_raw_config(self, project_dir: Path) -> dict[str, Any]:
        config_path = self._config_path(project_dir)
        if not config_path.is_file():
            raise ProjectNotFoundError(f"未找到项目配置文件：{project_dir.name}")
        try:
            raw_text = config_path.read_text(encoding="utf-8")
            if not raw_text.strip():
                return {}
            data = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            raise ProjectManagerError(f"项目配置文件格式错误：{exc}", status=500) from exc

        if not isinstance(data, dict):
            raise ProjectManagerError("项目配置文件内容无效", status=500)
        return data

    def _normalize_config(
        self, data: dict[str, Any], project_dir: Path, expected_name: str | None = None
    ) -> dict[str, Any]:
        now = _now_iso()
        return {
            "name": expected_name or str(data.get("name") or project_dir.name),
            "description": str(data.get("description") or ""),
            "positive_prompt": str(data.get("positive_prompt") or ""),
            "negative_prompt": str(data.get("negative_prompt") or ""),
            "created_at": str(data.get("created_at") or now),
            "updated_at": str(data.get("updated_at") or now),
        }

    def _read_config(self, project_dir: Path, expected_name: str | None = None) -> dict[str, Any]:
        data = self._read_raw_config(project_dir)
        return self._normalize_config(data, project_dir, expected_name=expected_name)

    def _write_config(self, project_dir: Path, data: dict[str, Any]) -> None:
        config_path = self._config_path(project_dir)
        tmp_path = project_dir / f".{CONFIG_FILENAME}.tmp"
        with tmp_path.open("w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        tmp_path.replace(config_path)

    def _list_extra_entries(self, project_dir: Path) -> list[str]:
        extras: list[str] = []
        for entry in sorted(project_dir.iterdir(), key=lambda p: p.name.lower()):
            if entry.name == CONFIG_FILENAME:
                continue
            extras.append(entry.name + ("/" if entry.is_dir() else ""))
        return extras

    def _iter_image_files(self, project_dir: Path) -> list[tuple[Path, str]]:
        """Recursively collect safe image files within project_dir."""
        root = project_dir.resolve()
        results: list[tuple[Path, str]] = []
        for entry in project_dir.rglob("*"):
            if not entry.is_file():
                continue
            if entry.suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            try:
                resolved = entry.resolve()
                if not resolved.is_relative_to(root):
                    continue
                rel = entry.relative_to(project_dir).as_posix()
            except (OSError, ValueError):
                continue
            results.append((entry, rel))
        return results

    def _count_images(self, project_dir: Path) -> int:
        return len(self._iter_image_files(project_dir))

    def create_project(
        self,
        name: str,
        description: str = "",
        positive_prompt: str = "",
        negative_prompt: str = "",
    ) -> dict[str, Any]:
        """Create a new project directory with a default project.json."""
        self.ensure_output_dir()
        safe_name, project_dir = self._project_dir(name)

        if project_dir.exists():
            raise ProjectExistsError(f"项目 '{safe_name}' 已存在")

        project_dir.mkdir(parents=False, exist_ok=False)
        now = _now_iso()
        config = {
            "name": safe_name,
            "description": str(description or ""),
            "positive_prompt": str(positive_prompt or ""),
            "negative_prompt": str(negative_prompt or ""),
            "created_at": now,
            "updated_at": now,
        }
        self._write_config(project_dir, config)
        return {**config, "image_count": 0, "output_dir": str(project_dir)}

    def list_projects(self) -> list[dict[str, Any]]:
        """List all valid projects inside the output directory."""
        if not self.output_dir.exists():
            return []

        projects: list[dict[str, Any]] = []
        for entry in self.output_dir.iterdir():
            if not entry.is_dir():
                continue
            config_path = self._config_path(entry)
            if not config_path.is_file():
                continue
            try:
                config = self._read_config(entry, expected_name=entry.name)
                projects.append(
                    {
                        **config,
                        "image_count": self._count_images(entry),
                        "output_dir": str(entry),
                    }
                )
            except ProjectManagerError:
                continue

        projects.sort(key=lambda item: item.get("updated_at", ""), reverse=True)
        return projects

    def get_project(self, name: str) -> dict[str, Any]:
        """Return project config details plus image count and directory path."""
        safe_name, project_dir = self._project_dir(name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")
        config = self._read_config(project_dir, expected_name=safe_name)
        return {
            **config,
            "image_count": self._count_images(project_dir),
            "output_dir": str(project_dir),
        }

    def rename_project(self, old_name: str, new_name: str) -> dict[str, Any]:
        """Rename a project directory and update project.json name atomically."""
        src_name, src_dir = self._project_dir(old_name)
        if not src_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{src_name}' 不存在")

        dst_name, dst_dir = self._project_dir(new_name)
        if dst_name == src_name:
            return self.get_project(src_name)

        same_case_insensitive = src_name.lower() == dst_name.lower()
        if dst_dir.exists() and not same_case_insensitive:
            raise ProjectExistsError(f"目标项目 '{dst_name}' 已存在")

        raw_config = self._read_raw_config(src_dir)
        normalized = self._normalize_config(raw_config, src_dir, expected_name=dst_name)

        try:
            if same_case_insensitive and dst_dir.exists():
                tmp_dir = self.output_dir / f".{src_name}.rename_tmp_{os.getpid()}"
                src_dir.rename(tmp_dir)
                try:
                    tmp_dir.rename(dst_dir)
                except Exception:
                    tmp_dir.rename(src_dir)
                    raise
            else:
                src_dir.rename(dst_dir)
        except OSError as exc:
            raise ProjectManagerError(
                f"重命名项目目录失败（目录可能正在被其他程序占用）：{exc}",
                status=500,
            ) from exc

        merged = {
            **raw_config,
            **normalized,
            "name": dst_name,
            "updated_at": _now_iso(),
        }
        self._write_config(dst_dir, merged)
        view = self._normalize_config(merged, dst_dir, expected_name=dst_name)
        return {
            **view,
            "image_count": self._count_images(dst_dir),
            "output_dir": str(dst_dir),
        }

    def update_project(
        self,
        name: str,
        *,
        new_name: str | None = None,
        description: str | None = None,
        positive_prompt: str | None = None,
        negative_prompt: str | None = None,
    ) -> dict[str, Any]:
        """Update editable fields of project.json (and optionally rename the directory)."""
        target_name = name
        if new_name is not None:
            cleaned_new = validate_project_name(new_name)
            cleaned_old = validate_project_name(name)
            if cleaned_new != cleaned_old:
                self.rename_project(cleaned_old, cleaned_new)
                target_name = cleaned_new

        safe_name, project_dir = self._project_dir(target_name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")

        raw_config = self._read_raw_config(project_dir)
        normalized = self._normalize_config(raw_config, project_dir, expected_name=safe_name)
        merged = {**raw_config, **normalized}

        if description is not None:
            merged["description"] = str(description)
        if positive_prompt is not None:
            merged["positive_prompt"] = str(positive_prompt)
        if negative_prompt is not None:
            merged["negative_prompt"] = str(negative_prompt)
        merged["name"] = safe_name
        merged["updated_at"] = _now_iso()

        self._write_config(project_dir, merged)
        view = self._normalize_config(merged, project_dir, expected_name=safe_name)
        return {
            **view,
            "image_count": self._count_images(project_dir),
            "output_dir": str(project_dir),
        }

    def delete_project(self, name: str, force: bool = False) -> dict[str, Any]:
        """Delete a project directory. Warns if files other than project.json exist."""
        safe_name, project_dir = self._project_dir(name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")

        extra_files = self._list_extra_entries(project_dir)
        if extra_files and not force:
            raise ConfirmationRequiredError(
                f"项目目录 '{safe_name}' 中除了配置文件外还包含 {len(extra_files)} 个文件/子目录，确认要全部删除吗？",
                extra_files=extra_files,
            )

        shutil.rmtree(project_dir)
        return {
            "deleted": True,
            "name": safe_name,
            "had_extra_files": bool(extra_files),
            "extra_files_count": len(extra_files),
        }

    def copy_project(self, source_name: str, new_name: str) -> dict[str, Any]:
        """Copy project config (prompts, description, extra fields) without copying images."""
        src_name, src_dir = self._project_dir(source_name)
        if not src_dir.is_dir():
            raise ProjectNotFoundError(f"源项目 '{src_name}' 不存在")

        dst_name, dst_dir = self._project_dir(new_name)
        if dst_dir.exists():
            raise ProjectExistsError(f"目标项目 '{dst_name}' 已存在")

        raw_src = self._read_raw_config(src_dir)
        norm_src = self._normalize_config(raw_src, src_dir, expected_name=src_name)

        self.ensure_output_dir()
        dst_dir.mkdir(parents=False, exist_ok=False)

        now = _now_iso()
        new_config = {
            **raw_src,
            "name": dst_name,
            "description": norm_src["description"],
            "positive_prompt": norm_src["positive_prompt"],
            "negative_prompt": norm_src["negative_prompt"],
            "created_at": now,
            "updated_at": now,
        }
        self._write_config(dst_dir, new_config)
        view = self._normalize_config(new_config, dst_dir, expected_name=dst_name)
        return {**view, "image_count": 0, "output_dir": str(dst_dir)}

    def list_images(self, name: str) -> list[dict[str, Any]]:
        """List image files recursively in a project directory sorted newest-first."""
        safe_name, project_dir = self._project_dir(name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")

        images: list[dict[str, Any]] = []
        for entry, rel_path in self._iter_image_files(project_dir):
            try:
                stat = entry.stat()
            except OSError:
                continue
            images.append(
                {
                    "filename": rel_path,
                    "relative_path": rel_path,
                    "basename": entry.name,
                    "size": stat.st_size,
                    "modified_at": datetime.fromtimestamp(
                        stat.st_mtime, tz=timezone.utc
                    ).isoformat(),
                    "mtime_ms": int(stat.st_mtime * 1000),
                    "_mtime": stat.st_mtime,
                }
            )

        images.sort(key=lambda item: item["_mtime"], reverse=True)
        for item in images:
            item.pop("_mtime", None)
        return images

    def resolve_image_path(self, name: str, filename: str) -> tuple[Path, str]:
        """Safely resolve an image file (root or subdir) inside a project directory."""
        safe_name, project_dir = self._project_dir(name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")

        safe_rel = validate_relative_image_path(filename)
        candidate = (project_dir / safe_rel).resolve()

        if candidate == project_dir or not candidate.is_relative_to(project_dir):
            raise ValidationError("非法图片路径")

        if candidate.suffix.lower() not in IMAGE_EXTENSIONS:
            raise ValidationError("不支持的图片格式")

        if not candidate.is_file():
            raise ProjectNotFoundError(f"图片文件不存在：{safe_rel}")

        content_type, _ = mimetypes.guess_type(candidate.name)
        return candidate, content_type or "application/octet-stream"

    def open_directory(self, name: str) -> dict[str, Any]:
        """Open a project directory in the host OS file explorer (Windows, macOS, WSL, Linux)."""
        safe_name, project_dir = self._project_dir(name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")

        path_str = str(project_dir)
        try:
            if sys.platform.startswith("win"):
                os.startfile(path_str)  # type: ignore[attr-defined]
            elif sys.platform == "darwin":
                subprocess.Popen(
                    ["open", path_str],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            elif _is_wsl():
                wslpath_bin = shutil.which("wslpath")
                explorer_bin = shutil.which("explorer.exe")
                if not wslpath_bin or not explorer_bin:
                    raise RuntimeError("未检测到 wslpath 或 explorer.exe")
                win_path = subprocess.check_output(
                    [wslpath_bin, "-w", path_str],
                    text=True,
                ).strip()
                subprocess.Popen(
                    [explorer_bin, win_path],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
                    raise RuntimeError("当前无桌面图形会话 (DISPLAY/WAYLAND_DISPLAY 未设置)")
                xdg_open = shutil.which("xdg-open")
                if not xdg_open:
                    raise FileNotFoundError("未找到 xdg-open 命令")
                subprocess.Popen(
                    [xdg_open, path_str],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
        except Exception as exc:
            raise ProjectManagerError(
                f"无法打开目录（当前环境可能不支持图形化文件管理器）：{exc}",
                status=500,
                extra={"path": path_str},
            ) from exc

        return {"opened": True, "name": safe_name, "path": path_str}
