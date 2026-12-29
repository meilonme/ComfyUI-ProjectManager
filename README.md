# ComfyUI-ProjectManager（项目管理插件）

面向 ComfyUI 的自定义节点与前端扩展，用于按项目统一管理输出目录、正负面提示词与生成图片，并在提交任务时自动拦截保存节点的存储路径。

## 目录结构

```text
ComfyUI-ProjectManager/
├── __init__.py               # 插件入口：导出节点映射、WEB_DIRECTORY ("./web/js") 并挂载后端路由
├── nodes.py                  # ProjectManagerNode 节点定义与输出端口
├── project_manager.py        # 核心逻辑：路径安全校验、CRUD、复制配置、递归图片/缩略图、打开目录、前缀拦截
├── server_routes.py          # 注册在 PromptServer.instance.routes 上的 aiohttp 接口
├── web/
│   └── js/
│       ├── project_manager.js   # 前端弹窗界面、顶部菜单与节点按钮、自动保存、图片灯箱、api.queuePrompt 拦截器
│       └── project_manager.css  # 弹窗、告警确认框、缩略图网格与灯箱样式
├── tests/
│   └── test_project_manager.py  # 单元测试（路径安全、CRUD、删除告警、仅复制配置、递归图片与缩略图、路由测试）
├── pyproject.toml
├── requirements.txt
└── .gitignore
```

## 核心功能

1. **创建项目**：点击「创建项目」打开小窗，填写「项目名」与「说明信息」（支持实时非法字符与重名校验）。后端严格校验项目名（禁止路径穿越、分隔符、保留名称等非法字符），自动在 `<ComfyUI output>/<项目名>/` 创建目录并生成默认项目配置文件 `project.json`。
2. **项目列表**：展示已创建的项目（含递归图片数量与说明摘要），支持搜索筛选。点击任意项目打开详情，每项均提供「删除」按钮。搜索列表和刷新图片均采用局部更新，不会打断提示词编辑。
3. **删除项目**：删除前后端会检查目录中除 `project.json` 外是否包含其他文件或子目录；若存在，返回警告状态并由前端弹出自定义告警确认窗口（展示额外文件数量与预览列表），确认后才彻底删除并立即从列表移除。
4. **复制项目**：输入新项目名，先自动保存当前未落盘的编辑，再将项目配置文件完整复制到新项目目录（包括说明信息、正面提示词、负面提示词等），**不复制任何图片或子目录文件**。
5. **项目详情**：点击节点上的「项目名」组件或顶部菜单栏「项目管理」按钮打开管理面板。详情页支持修改「项目名」（同步重命名磁盘项目目录并自动更新节点绑定与图片链接）、「说明信息」、「正面提示词」与「负面提示词」（支持 500ms 防抖自动保存及失焦/切换前自动保存，并保留显式「保存配置」按钮）。节点上「说明信息」位于「项目名」下方单行只读展示（禁止在节点界面直接修改），输出连接点直接对齐在对应组件右侧，默认显示 `项目名`、`正面提示词`、`负面提示词` 连接点，并默认隐藏 `说明信息` 和 `输出目录` 连接点（可通过节点右键菜单切换显示/隐藏）。
6. **图片列表**：在项目详情页递归展示项目目录（含子目录）内所有图片缩略图（支持 `.png` / `.jpg` / `.jpeg` / `.webp` / `.gif` / `.bmp` / `.tiff`；环境装有 Pillow 时自动按需生成轻量缩略图，否则无缝回退原图），生图完成后自动静默刷新；点击缩略图在灯箱弹窗中查看大图，支持 `←`/`→` 切换上一张/下一张、`Esc` 关闭以及新标签页打开原图。
7. **打开目录**：调用后端接口在宿主机资源管理器中打开当前项目目录（兼容 Windows `os.startfile`、macOS `open`、WSL `wslpath + explorer.exe`、Linux `xdg-open`）；无图形环境失败时在状态栏提供一键「复制目录路径」回退。
8. **拦截存储目录**：默认开启（`true`）。通过包装前端 `api.queuePrompt`，当画布中存在 `ProjectManagerNode` 且其「拦截存储目录」为开启状态、项目名非空时，自动检查提交的 `output` 中所有含 `filename_prefix` 的输出节点；若前缀未以 `"{项目名}/"` 开头，则自动补上 `"{项目名}/"` 开头。画布中无 `ProjectManagerNode` 或开关关闭时均不拦截。

## 安装方式

1. 将本项目目录放入 ComfyUI 的 `custom_nodes/` 目录：
   ```bash
   cd ComfyUI/custom_nodes
   git clone https://github.com/meilonme/ComfyUI-ProjectManager.git
   ```
   或直接解压压缩包到 `ComfyUI/custom_nodes/ComfyUI-ProjectManager`。
2. 重启 ComfyUI，刷新浏览器页面。
3. 在节点菜单中找到 **项目管理 -> 项目管理 (Project Manager)**，或点击顶部菜单栏中的 **项目管理** 按钮打开管理面板。

## 后端接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/project_manager/projects` | 获取项目列表 |
| `POST` | `/project_manager/projects` | 创建新项目 |
| `GET` | `/project_manager/projects/{name}` | 获取项目详情 |
| `PUT` | `/project_manager/projects/{name}` | 更新项目配置（支持传入 `new_name` 同步重命名目录） |
| `POST` | `/project_manager/projects/{name}/rename` | 重命名项目并同步修改项目目录名 |
| `DELETE` | `/project_manager/projects/{name}?force=false` | 删除项目（有额外文件且未 force 时返回 409 警告） |
| `POST` | `/project_manager/projects/{name}/delete` | 删除项目（POST 兼容入口） |
| `POST` | `/project_manager/projects/{name}/copy` | 仅复制项目配置到新项目 |
| `GET` | `/project_manager/projects/{name}/images` | 递归获取项目图片列表（含原图与缩略图 URL） |
| `GET` | `/project_manager/projects/{name}/image?file=...&thumb=1&size=320` | 安全读取单张图片或缩略图 |
| `POST` | `/project_manager/projects/{name}/open` | 在系统文件管理器中打开项目目录 |

## 运行单元测试

```bash
python3 -m unittest discover -s tests -v
```
