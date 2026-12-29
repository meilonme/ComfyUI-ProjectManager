import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const EXTENSION_NAME = "ComfyUI.ProjectManager";
const NODE_TYPE = "ProjectManagerNode";
const API_BASE = "/project_manager";

const state = {
  projects: [],
  selectedName: "",
  selectedProject: null,
  images: [],
  interceptSaveDir: true,
  activeNode: null,
  searchQuery: "",
  statusText: "就绪",
  statusType: "info",
  overlayEl: null,
};

function injectStylesheet() {
  if (document.getElementById("pm-stylesheet")) return;
  const link = document.createElement("link");
  link.id = "pm-stylesheet";
  link.rel = "stylesheet";
  link.href = new URL("./project_manager.css", import.meta.url).href;
  document.head.appendChild(link);
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "className") {
      node.className = value;
    } else if (key === "textContent") {
      node.textContent = value;
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value !== undefined && value !== null) {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

async function apiRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const resp = await api.fetchApi(`${API_BASE}${path}`, {
    ...options,
    headers,
  });
  let data = {};
  try {
    data = await resp.json();
  } catch {
    data = { ok: false, error: `HTTP ${resp.status}` };
  }
  return { ok: resp.ok && data.ok !== false, status: resp.status, data };
}

function setStatus(text, type = "info") {
  state.statusText = text;
  state.statusType = type;
  const bar = state.overlayEl?.querySelector(".pm-status");
  if (bar) {
    bar.textContent = text;
    bar.className = `pm-status ${type === "info" ? "" : type}`;
  }
}

function getWidget(node, name) {
  return node?.widgets?.find((w) => w.name === name) || null;
}

function setWidgetValue(node, name, value) {
  const w = getWidget(node, name);
  if (!w) return;
  w.value = value;
  if (typeof w.callback === "function") {
    w.callback(value);
  }
}

function syncProjectToNode(project, node = state.activeNode) {
  if (!node || !project) return;
  setWidgetValue(node, "项目名", project.name || "");
  setWidgetValue(node, "正面提示词", project.positive_prompt || "");
  setWidgetValue(node, "负面提示词", project.negative_prompt || "");
  setWidgetValue(node, "说明信息", project.description || "");
  setWidgetValue(node, "拦截存储目录", Boolean(state.interceptSaveDir));
  node.setDirtyCanvas?.(true, true);
}

function clearProjectFromNodes(deletedName) {
  const nodes = app.graph?._nodes || [];
  for (const node of nodes) {
    if (node.comfyClass !== NODE_TYPE) continue;
    const w = getWidget(node, "项目名");
    if (w && w.value === deletedName) {
      setWidgetValue(node, "项目名", "");
      setWidgetValue(node, "正面提示词", "");
      setWidgetValue(node, "负面提示词", "");
      setWidgetValue(node, "说明信息", "");
      node.setDirtyCanvas?.(true, true);
    }
  }
}

function applyProjectPrefix(prefix, projectName) {
  const cleanName = String(projectName || "").trim();
  if (!cleanName) return prefix;
  const normalized = String(prefix || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const target = `${cleanName}/`;
  if (normalized === cleanName || normalized.startsWith(target)) {
    return normalized;
  }
  return normalized ? `${target}${normalized}` : `${target}ComfyUI`;
}

function installQueueInterceptor() {
  if (api.__pmInterceptInstalled) return;
  api.__pmInterceptInstalled = true;

  const originalQueuePrompt = api.queuePrompt.bind(api);
  api.queuePrompt = async function (number, promptData) {
    try {
      const output = promptData?.output;
      if (output && typeof output === "object") {
        let projectName = "";
        let shouldIntercept = false;

        // 1. Inspect ProjectManagerNode inside the submitted prompt graph.
        for (const nodeData of Object.values(output)) {
          if (nodeData?.class_type === NODE_TYPE && nodeData?.inputs) {
            const pName = String(nodeData.inputs["项目名"] || "").trim();
            const interceptFlag =
              nodeData.inputs["拦截存储目录"] !== undefined
                ? Boolean(nodeData.inputs["拦截存储目录"])
                : state.interceptSaveDir;
            if (pName && interceptFlag) {
              projectName = pName;
              shouldIntercept = true;
              break;
            }
          }
        }

        // 2. Fallback to current active selection if the toggle is enabled.
        if (!shouldIntercept && state.interceptSaveDir && state.selectedName) {
          const hasManagerNode = (app.graph?._nodes || []).some(
            (n) => n.comfyClass === NODE_TYPE
          );
          if (hasManagerNode) {
            projectName = state.selectedName;
            shouldIntercept = true;
          }
        }

        if (shouldIntercept && projectName) {
          let modified = 0;
          for (const nodeData of Object.values(output)) {
            const inputs = nodeData?.inputs;
            if (!inputs || typeof inputs !== "object") continue;
            if (typeof inputs.filename_prefix === "string") {
              const updated = applyProjectPrefix(inputs.filename_prefix, projectName);
              if (updated !== inputs.filename_prefix) {
                inputs.filename_prefix = updated;
                modified += 1;
              }
            }
          }
          if (modified > 0) {
            console.log(
              `[ComfyUI-ProjectManager] 已拦截 ${modified} 个输出节点的存储目录，前缀设为: ${projectName}/`
            );
          }
        }
      }
    } catch (err) {
      console.warn("[ComfyUI-ProjectManager] 拦截存储目录时出错:", err);
    }

    return originalQueuePrompt(number, promptData);
  };
}

function openCreateProjectModal(onCreated) {
  const nameInput = el("input", {
    className: "pm-input",
    type: "text",
    placeholder: "请输入项目名（不支持 / \\ : * ? \" < > |）",
  });
  const descInput = el("textarea", {
    className: "pm-textarea",
    placeholder: "请输入项目说明信息（可选）",
  });
  const errBox = el("div", { className: "pm-empty", style: "display:none;color:#fca5a5;padding:4px 0;text-align:left;" });

  const close = () => overlay.remove();

  const submit = async () => {
    const name = nameInput.value.trim();
    const description = descInput.value.trim();
    if (!name) {
      errBox.style.display = "block";
      errBox.textContent = "项目名不能为空";
      nameInput.focus();
      return;
    }
    const res = await apiRequest("/projects", {
      method: "POST",
      body: JSON.stringify({ name, description }),
    });
    if (!res.ok) {
      errBox.style.display = "block";
      errBox.textContent = res.data?.error || "创建项目失败";
      return;
    }
    close();
    if (typeof onCreated === "function") {
      await onCreated(res.data.project);
    }
  };

  const overlay = el("div", { className: "pm-overlay", style: "z-index:10010;" }, [
    el("div", { className: "pm-modal pm-modal-sm" }, [
      el("div", { className: "pm-modal-header" }, [
        el("div", { className: "pm-modal-title", textContent: "创建项目" }),
        el("button", { className: "pm-close-btn", textContent: "×", onClick: close }),
      ]),
      el("div", { className: "pm-dialog-body" }, [
        el("div", { className: "pm-field" }, [
          el("label", { className: "pm-label", textContent: "项目名" }),
          nameInput,
        ]),
        el("div", { className: "pm-field" }, [
          el("label", { className: "pm-label", textContent: "说明信息" }),
          descInput,
        ]),
        errBox,
      ]),
      el("div", { className: "pm-dialog-footer" }, [
        el("button", { className: "pm-btn", textContent: "取消", onClick: close }),
        el("button", { className: "pm-btn pm-btn-primary", textContent: "确定创建", onClick: submit }),
      ]),
    ]),
  ]);

  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") close();
  });

  document.body.appendChild(overlay);
  nameInput.focus();
}

function openCopyProjectModal(sourceName, onCopied) {
  const newNameInput = el("input", {
    className: "pm-input",
    type: "text",
    value: `${sourceName}_copy`,
    placeholder: "请输入新项目名",
  });
  const errBox = el("div", { style: "display:none;color:#fca5a5;font-size:12px;" });
  const close = () => overlay.remove();

  const submit = async () => {
    const newName = newNameInput.value.trim();
    if (!newName) {
      errBox.style.display = "block";
      errBox.textContent = "新项目名不能为空";
      return;
    }
    const res = await apiRequest(`/projects/${encodeURIComponent(sourceName)}/copy`, {
      method: "POST",
      body: JSON.stringify({ new_name: newName }),
    });
    if (!res.ok) {
      errBox.style.display = "block";
      errBox.textContent = res.data?.error || "复制项目失败";
      return;
    }
    close();
    if (typeof onCopied === "function") {
      await onCopied(res.data.project);
    }
  };

  const overlay = el("div", { className: "pm-overlay", style: "z-index:10010;" }, [
    el("div", { className: "pm-modal pm-modal-sm" }, [
      el("div", { className: "pm-modal-header" }, [
        el("div", { className: "pm-modal-title", textContent: `复制项目：${sourceName}` }),
        el("button", { className: "pm-close-btn", textContent: "×", onClick: close }),
      ]),
      el("div", { className: "pm-dialog-body" }, [
        el("div", {
          style: "font-size:12px;color:#9ca3af;",
          textContent: "仅复制项目配置（说明信息、正面提示词、负面提示词），不复制任何图片。",
        }),
        el("div", { className: "pm-field" }, [
          el("label", { className: "pm-label", textContent: "新项目名" }),
          newNameInput,
        ]),
        errBox,
      ]),
      el("div", { className: "pm-dialog-footer" }, [
        el("button", { className: "pm-btn", textContent: "取消", onClick: close }),
        el("button", { className: "pm-btn pm-btn-primary", textContent: "确认复制", onClick: submit }),
      ]),
    ]),
  ]);

  newNameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") close();
  });

  document.body.appendChild(overlay);
  newNameInput.focus();
  newNameInput.select();
}

function openImageLightbox(image) {
  const close = () => overlay.remove();
  const overlay = el(
    "div",
    {
      className: "pm-overlay",
      style: "z-index:10020;",
      onClick: (e) => {
        if (e.target === overlay) close();
      },
    },
    [
      el("div", { className: "pm-modal", style: "width:auto;height:auto;max-width:92vw;max-height:92vh;" }, [
        el("div", { className: "pm-modal-header" }, [
          el("div", { className: "pm-modal-title", textContent: image.filename }),
          el("div", { style: "display:flex;gap:8px;align-items:center;" }, [
            el("a", {
              className: "pm-btn pm-btn-sm",
              href: image.url,
              target: "_blank",
              rel: "noopener noreferrer",
              textContent: "新标签页打开",
              style: "text-decoration:none;",
            }),
            el("button", { className: "pm-close-btn", textContent: "×", onClick: close }),
          ]),
        ]),
        el("div", { className: "pm-lightbox-body" }, [
          el("img", { className: "pm-lightbox-img", src: image.url, alt: image.filename }),
        ]),
      ]),
    ]
  );
  document.body.appendChild(overlay);
}

async function deleteProjectWithConfirm(projectName, refreshCallback) {
  const firstTry = await apiRequest(`/projects/${encodeURIComponent(projectName)}?force=false`, {
    method: "DELETE",
  });

  if (firstTry.ok) {
    setStatus(`已删除项目：${projectName}`, "success");
    clearProjectFromNodes(projectName);
    if (state.selectedName === projectName) {
      state.selectedName = "";
      state.selectedProject = null;
      state.images = [];
    }
    await refreshCallback();
    return;
  }

  if (firstTry.data?.needs_confirmation) {
    const count = firstTry.data.extra_files_count || 0;
    const preview = (firstTry.data.extra_files_preview || []).join("、");
    const msg =
      `项目「${projectName}」目录中除配置文件外还包含 ${count} 个文件/目录` +
      (preview ? `（如：${preview}）` : "") +
      `。\n\n确定要彻底删除整个项目目录吗？此操作无法撤销。`;

    if (!window.confirm(msg)) {
      setStatus("已取消删除", "info");
      return;
    }

    const secondTry = await apiRequest(`/projects/${encodeURIComponent(projectName)}?force=true`, {
      method: "DELETE",
    });
    if (!secondTry.ok) {
      setStatus(secondTry.data?.error || "删除项目失败", "error");
      return;
    }

    setStatus(`已删除项目及目录内文件：${projectName}`, "success");
    clearProjectFromNodes(projectName);
    if (state.selectedName === projectName) {
      state.selectedName = "";
      state.selectedProject = null;
      state.images = [];
    }
    await refreshCallback();
    return;
  }

  setStatus(firstTry.data?.error || "删除项目失败", "error");
}

async function loadProjects() {
  const res = await apiRequest("/projects");
  if (!res.ok) {
    setStatus(res.data?.error || "加载项目列表失败", "error");
    return false;
  }
  state.projects = res.data.projects || [];
  return true;
}

async function selectProject(name) {
  state.selectedName = name;
  const detailRes = await apiRequest(`/projects/${encodeURIComponent(name)}`);
  if (!detailRes.ok) {
    setStatus(detailRes.data?.error || "加载项目详情失败", "error");
    return;
  }
  state.selectedProject = detailRes.data.project;
  syncProjectToNode(state.selectedProject);

  const imgRes = await apiRequest(`/projects/${encodeURIComponent(name)}/images`);
  state.images = imgRes.ok ? imgRes.data.images || [] : [];
  renderManagerModal();
  setStatus(`已选中项目：${name}（共 ${state.images.length} 张图片）`, "info");
}

function renderManagerModal() {
  const overlay = state.overlayEl;
  if (!overlay) return;

  const listEl = overlay.querySelector(".pm-list");
  const detailsEl = overlay.querySelector(".pm-details");
  if (!listEl || !detailsEl) return;

  // Render project list
  listEl.innerHTML = "";
  const query = state.searchQuery.trim().toLowerCase();
  const filtered = query
    ? state.projects.filter(
        (p) =>
          p.name.toLowerCase().includes(query) ||
          (p.description || "").toLowerCase().includes(query)
      )
    : state.projects;

  if (filtered.length === 0) {
    listEl.appendChild(
      el("div", {
        className: "pm-empty",
        textContent: state.projects.length === 0 ? "暂无项目，点击上方「创建项目」开始" : "未找到匹配的项目",
      })
    );
  } else {
    for (const proj of filtered) {
      const isActive = proj.name === state.selectedName;
      const item = el(
        "div",
        {
          className: `pm-list-item${isActive ? " active" : ""}`,
          onClick: () => selectProject(proj.name),
        },
        [
          el("div", { className: "pm-list-item-info" }, [
            el("div", { className: "pm-list-item-name", textContent: proj.name }),
            el("div", {
              className: "pm-list-item-meta",
              textContent: `${proj.image_count ?? 0} 张图片${proj.description ? ` · ${proj.description}` : ""}`,
            }),
          ]),
          el("button", {
            className: "pm-btn pm-btn-danger pm-btn-sm",
            textContent: "删除",
            onClick: (e) => {
              e.stopPropagation();
              deleteProjectWithConfirm(proj.name, async () => {
                await loadProjects();
                renderManagerModal();
              });
            },
          }),
        ]
      );
      listEl.appendChild(item);
    }
  }

  // Render project details
  detailsEl.innerHTML = "";
  const proj = state.selectedProject;
  if (!proj) {
    detailsEl.appendChild(
      el("div", {
        className: "pm-empty",
        textContent: "请从左侧「项目列表」选择一个项目查看详情，或点击「创建项目」。",
      })
    );
    return;
  }

  const descInput = el("input", {
    className: "pm-input",
    type: "text",
    value: proj.description || "",
    placeholder: "项目说明信息",
  });
  const posInput = el("textarea", {
    className: "pm-textarea",
    placeholder: "输入正面提示词...",
  });
  posInput.value = proj.positive_prompt || "";

  const negInput = el("textarea", {
    className: "pm-textarea",
    placeholder: "输入负面提示词...",
  });
  negInput.value = proj.negative_prompt || "";

  const saveChanges = async () => {
    const res = await apiRequest(`/projects/${encodeURIComponent(proj.name)}`, {
      method: "PUT",
      body: JSON.stringify({
        description: descInput.value,
        positive_prompt: posInput.value,
        negative_prompt: negInput.value,
      }),
    });
    if (!res.ok) {
      setStatus(res.data?.error || "保存失败", "error");
      return;
    }
    state.selectedProject = res.data.project;
    syncProjectToNode(state.selectedProject);
    await loadProjects();
    renderManagerModal();
    setStatus(`已保存项目配置：${proj.name}`, "success");
  };

  const openDir = async () => {
    const res = await apiRequest(`/projects/${encodeURIComponent(proj.name)}/open`, {
      method: "POST",
    });
    if (!res.ok) {
      setStatus(res.data?.error || "打开目录失败", "error");
      return;
    }
    setStatus(`已请求打开目录：${res.data.path || proj.output_dir}`, "success");
  };

  const refreshImages = async () => {
    const res = await apiRequest(`/projects/${encodeURIComponent(proj.name)}/images`);
    if (!res.ok) {
      setStatus(res.data?.error || "刷新图片列表失败", "error");
      return;
    }
    state.images = res.data.images || [];
    renderManagerModal();
    setStatus(`已刷新图片列表（共 ${state.images.length} 张）`, "info");
  };

  const imageGrid =
    state.images.length === 0
      ? el("div", { className: "pm-empty", textContent: "该目录中暂无图片文件。" })
      : el(
          "div",
          { className: "pm-image-grid" },
          state.images.map((img) =>
            el(
              "div",
              {
                className: "pm-thumb-card",
                title: img.filename,
                onClick: () => openImageLightbox(img),
              },
              [
                el("img", {
                  className: "pm-thumb-img",
                  src: img.url,
                  alt: img.filename,
                  loading: "lazy",
                }),
                el("div", { className: "pm-thumb-name", textContent: img.filename }),
              ]
            )
          )
        );

  detailsEl.appendChild(
    el("div", { className: "pm-details-header" }, [
      el("div", { className: "pm-details-title", textContent: proj.name }),
      el("div", { className: "pm-details-actions" }, [
        el("button", { className: "pm-btn pm-btn-primary", textContent: "保存配置", onClick: saveChanges }),
        el("button", {
          className: "pm-btn",
          textContent: "复制项目",
          onClick: () =>
            openCopyProjectModal(proj.name, async (copied) => {
              await loadProjects();
              await selectProject(copied.name);
              setStatus(`已复制项目：${copied.name}`, "success");
            }),
        }),
        el("button", { className: "pm-btn", textContent: "打开目录", onClick: openDir }),
        el("button", {
          className: "pm-btn pm-btn-danger",
          textContent: "删除项目",
          onClick: () =>
            deleteProjectWithConfirm(proj.name, async () => {
              await loadProjects();
              renderManagerModal();
            }),
        }),
      ]),
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-field" }, [
      el("label", { className: "pm-label", textContent: "说明信息" }),
      descInput,
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-field" }, [
      el("label", { className: "pm-label", textContent: "正面提示词" }),
      posInput,
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-field" }, [
      el("label", { className: "pm-label", textContent: "负面提示词" }),
      negInput,
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-images-section" }, [
      el("div", { className: "pm-images-header" }, [
        el("div", { className: "pm-label", textContent: `图片列表 (${state.images.length})` }),
        el("button", { className: "pm-btn pm-btn-sm", textContent: "刷新图片", onClick: refreshImages }),
      ]),
      imageGrid,
    ])
  );
}

async function openManagerModal(node = null) {
  injectStylesheet();
  if (node) {
    state.activeNode = node;
    const nodeName = String(getWidget(node, "项目名")?.value || "").trim();
    const interceptWidget = getWidget(node, "拦截存储目录");
    if (interceptWidget) {
      state.interceptSaveDir = Boolean(interceptWidget.value);
    }
    if (nodeName) {
      state.selectedName = nodeName;
    }
  }

  if (state.overlayEl) {
    state.overlayEl.remove();
  }

  const close = () => {
    state.overlayEl?.remove();
    state.overlayEl = null;
  };

  const interceptCheckbox = el("input", {
    type: "checkbox",
    ...(state.interceptSaveDir ? { checked: "checked" } : {}),
  });
  interceptCheckbox.checked = state.interceptSaveDir;
  interceptCheckbox.addEventListener("change", () => {
    state.interceptSaveDir = interceptCheckbox.checked;
    if (state.activeNode) {
      setWidgetValue(state.activeNode, "拦截存储目录", state.interceptSaveDir);
      state.activeNode.setDirtyCanvas?.(true, true);
    }
    setStatus(
      state.interceptSaveDir
        ? "已开启「拦截存储目录」：保存节点会自动添加项目前缀"
        : "已关闭「拦截存储目录」",
      "info"
    );
  });

  const searchInput = el("input", {
    className: "pm-input",
    type: "text",
    value: state.searchQuery,
    placeholder: "搜索项目...",
    onInput: (e) => {
      state.searchQuery = e.target.value;
      renderManagerModal();
    },
  });

  const overlay = el(
    "div",
    {
      className: "pm-overlay",
      onClick: (e) => {
        if (e.target === overlay) close();
      },
    },
    [
      el("div", { className: "pm-modal" }, [
        el("div", { className: "pm-modal-header" }, [
          el("div", { className: "pm-modal-title", textContent: "项目管理 (Project Manager)" }),
          el("button", { className: "pm-close-btn", textContent: "×", onClick: close }),
        ]),
        el("div", { className: "pm-body" }, [
          el("div", { className: "pm-sidebar" }, [
            el("div", { className: "pm-sidebar-controls" }, [
              el("div", { style: "display:flex;gap:6px;" }, [
                el("button", {
                  className: "pm-btn pm-btn-primary pm-btn-block",
                  textContent: "创建项目",
                  onClick: () =>
                    openCreateProjectModal(async (created) => {
                      await loadProjects();
                      await selectProject(created.name);
                      setStatus(`已创建项目：${created.name}`, "success");
                    }),
                }),
                el("button", {
                  className: "pm-btn",
                  textContent: "刷新",
                  onClick: async () => {
                    await loadProjects();
                    renderManagerModal();
                    setStatus("项目列表已刷新", "info");
                  },
                }),
              ]),
              searchInput,
              el("label", { className: "pm-toggle-row" }, [
                el("span", { textContent: "拦截存储目录" }),
                interceptCheckbox,
              ]),
            ]),
            el("div", { className: "pm-list" }),
          ]),
          el("div", { className: "pm-details" }),
        ]),
        el("div", { className: "pm-status", textContent: state.statusText }),
      ]),
    ]
  );

  state.overlayEl = overlay;
  document.body.appendChild(overlay);

  await loadProjects();
  if (state.selectedName && state.projects.some((p) => p.name === state.selectedName)) {
    await selectProject(state.selectedName);
  } else {
    state.selectedProject = null;
    state.images = [];
    renderManagerModal();
  }
}

app.registerExtension({
  name: EXTENSION_NAME,
  async setup() {
    injectStylesheet();
    installQueueInterceptor();
  },
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = onNodeCreated?.apply(this, arguments);

      injectStylesheet();
      const bar = el("div", { className: "pm-node-bar" }, [
        el("div", { className: "pm-node-bar-row" }, [
          el("button", {
            className: "pm-btn pm-btn-primary pm-btn-block",
            textContent: "创建项目",
            onClick: () =>
              openCreateProjectModal(async (created) => {
                state.activeNode = this;
                state.selectedName = created.name;
                state.selectedProject = created;
                syncProjectToNode(created, this);
                await loadProjects();
                await openManagerModal(this);
              }),
          }),
          el("button", {
            className: "pm-btn pm-btn-block",
            textContent: "项目列表 / 详情",
            onClick: () => openManagerModal(this),
          }),
        ]),
      ]);

      this.addDOMWidget("pm_controls", "pm_controls", bar, {
        serialize: false,
        hideOnZoom: false,
      });

      this.setSize([Math.max(this.size[0] || 300, 320), Math.max(this.size[1] || 280, 320)]);
      return result;
    };
  },
});
