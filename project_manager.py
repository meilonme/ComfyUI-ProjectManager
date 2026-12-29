"""Core backend logic for ComfyUI-ProjectManager."""

from __future__ import annotations

from datetime import datetime, timezone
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


def apply_project_prefix(filename_prefix: str, project_name: str) -> str:
    """Prepend '{project_name}/' to filename_prefix if not already present."""
    safe_name = validate_project_name(project_name)
    normalized = (filename_prefix or "").replace("\\", "/").lstrip("/")
    target_prefix = f"{safe_name}/"

    if normalized == safe_name or normalized.startswith(target_prefix):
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

    def _read_config(self, project_dir: Path, expected_name: str | None = None) -> dict[str, Any]:
        config_path = self._config_path(project_dir)
        if not config_path.is_file():
            raise ProjectNotFoundError(f"未找到项目配置文件：{project_dir.name}")
        try:
            with config_path.open("r", encoding="utf-8") as fh:
                data = json.load(fh)
        except json.JSONDecodeError as exc:
            raise ProjectManagerError(f"项目配置文件格式错误：{exc}", status=500) from exc

        if not isinstance(data, dict):
            raise ProjectManagerError("项目配置文件内容无效", status=500)

        now = _now_iso()
        return {
            "name": expected_name or str(data.get("name") or project_dir.name),
            "description": str(data.get("description") or ""),
            "positive_prompt": str(data.get("positive_prompt") or ""),
            "negative_prompt": str(data.get("negative_prompt") or ""),
            "created_at": str(data.get("created_at") or now),
            "updated_at": str(data.get("updated_at") or now),
        }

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

    def _count_images(self, project_dir: Path) -> int:
        count = 0
        for entry in project_dir.iterdir():
            if entry.is_file() and entry.suffix.lower() in IMAGE_EXTENSIONS:
                count += 1
        return count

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

    def update_project(
        self,
        name: str,
        *,
        description: str | None = None,
        positive_prompt: str | None = None,
        negative_prompt: str | None = None,
    ) -> dict[str, Any]:
        """Update editable fields of project.json."""
        safe_name, project_dir = self._project_dir(name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")

        config = self._read_config(project_dir, expected_name=safe_name)
        if description is not None:
            config["description"] = str(description)
        if positive_prompt is not None:
            config["positive_prompt"] = str(positive_prompt)
        if negative_prompt is not None:
            config["negative_prompt"] = str(negative_prompt)
        config["updated_at"] = _now_iso()

        self._write_config(project_dir, config)
        return {
            **config,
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
        """Copy project config (description, positive/negative prompts) without images."""
        src_name, src_dir = self._project_dir(source_name)
        if not src_dir.is_dir():
            raise ProjectNotFoundError(f"源项目 '{src_name}' 不存在")

        dst_name, dst_dir = self._project_dir(new_name)
        if dst_dir.exists():
            raise ProjectExistsError(f"目标项目 '{dst_name}' 已存在")

        src_config = self._read_config(src_dir, expected_name=src_name)
        self.ensure_output_dir()
        dst_dir.mkdir(parents=False, exist_ok=False)

        now = _now_iso()
        new_config = {
            "name": dst_name,
            "description": src_config["description"],
            "positive_prompt": src_config["positive_prompt"],
            "negative_prompt": src_config["negative_prompt"],
            "created_at": now,
            "updated_at": now,
        }
        self._write_config(dst_dir, new_config)
        return {**new_config, "image_count": 0, "output_dir": str(dst_dir)}

    def list_images(self, name: str) -> list[dict[str, Any]]:
        """List image files in a project directory sorted newest-first."""
        safe_name, project_dir = self._project_dir(name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")

        images: list[dict[str, Any]] = []
        for entry in project_dir.iterdir():
            if not entry.is_file() or entry.suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            stat = entry.stat()
            images.append(
                {
                    "filename": entry.name,
                    "size": stat.st_size,
                    "modified_at": datetime.fromtimestamp(
                        stat.st_mtime, tz=timezone.utc
                    ).isoformat(),
                    "mtime": stat.st_mtime,
                }
            )

        images.sort(key=lambda item: item["mtime"], reverse=True)
        for item in images:
            item.pop("mtime", None)
        return images

    def resolve_image_path(self, name: str, filename: str) -> tuple[Path, str]:
        """Safely resolve an image file inside a project directory and return (path, content_type)."""
        safe_name, project_dir = self._project_dir(name)
        if not project_dir.is_dir():
            raise ProjectNotFoundError(f"项目 '{safe_name}' 不存在")

        safe_file = validate_filename(filename)
        candidate = (project_dir / safe_file).resolve()

        if candidate.parent != project_dir:
            raise ValidationError("非法图片路径")

        if candidate.suffix.lower() not in IMAGE_EXTENSIONS:
            raise ValidationError("不支持的图片格式")

        if not candidate.is_file():
            raise ProjectNotFoundError(f"图片文件不存在：{safe_file}")

        content_type, _ = mimetypes.guess_type(candidate.name)
        return candidate, content_type or "application/octet-stream"

    def open_directory(self, name: str) -> dict[str, Any]:
        """Open a project directory in the host OS file explorer."""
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
            else:
                subprocess.Popen(
                    ["xdg-open", path_str],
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
