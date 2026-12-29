"""ComfyUI custom node definition for Project Manager."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .project_manager import ProjectManager, ProjectManagerError

try:
    import folder_paths  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - fallback when running outside ComfyUI
    folder_paths = None


def get_comfy_output_dir() -> Path:
    """Resolve ComfyUI's output directory with a safe fallback."""
    if folder_paths is not None and hasattr(folder_paths, "get_output_directory"):
        return Path(folder_paths.get_output_directory())
    return Path.cwd() / "output"


class ProjectManagerNode:
    """Manage project folders, prompts, and output directory interception."""

    CATEGORY = "项目管理"
    FUNCTION = "execute"
    RETURN_TYPES = ("STRING", "STRING", "STRING", "STRING", "STRING")
    RETURN_NAMES = ("项目名", "正面提示词", "负面提示词", "说明信息", "输出目录")
    OUTPUT_NODE = False

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, Any]:
        return {
            "required": {
                "项目名": ("STRING", {"default": "", "multiline": False}),
                "正面提示词": ("STRING", {"default": "", "multiline": True}),
                "负面提示词": ("STRING", {"default": "", "multiline": True}),
                "说明信息": ("STRING", {"default": "", "multiline": True}),
                "拦截存储目录": ("BOOLEAN", {"default": True}),
            }
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs: Any) -> float:
        # Ensure edits to project.json are reflected on subsequent runs.
        project_name = str(kwargs.get("项目名") or "").strip()
        if not project_name:
            return float("NaN")
        try:
            manager = ProjectManager(get_comfy_output_dir())
            data = manager.get_project(project_name)
            return hash(
                (
                    data.get("updated_at", ""),
                    data.get("positive_prompt", ""),
                    data.get("negative_prompt", ""),
                    data.get("description", ""),
                    kwargs.get("拦截存储目录", True),
                )
            )
        except Exception:
            return float("NaN")

    def execute(
        self,
        项目名: str = "",
        正面提示词: str = "",
        负面提示词: str = "",
        说明信息: str = "",
        拦截存储目录: bool = True,
    ) -> tuple[str, str, str, str, str]:
        name = (项目名 or "").strip()
        positive = 正面提示词 or ""
        negative = 负面提示词 or ""
        description = 说明信息 or ""
        output_dir = str(get_comfy_output_dir())

        if name:
            manager = ProjectManager(get_comfy_output_dir())
            try:
                data = manager.get_project(name)
                name = data["name"]
                positive = data["positive_prompt"]
                negative = data["negative_prompt"]
                description = data["description"]
                output_dir = data["output_dir"]
            except ProjectManagerError:
                output_dir = str(get_comfy_output_dir() / name)

        return (name, positive, negative, description, output_dir)


NODE_CLASS_MAPPINGS = {
    "ProjectManagerNode": ProjectManagerNode,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "ProjectManagerNode": "项目管理 (Project Manager)",
}
