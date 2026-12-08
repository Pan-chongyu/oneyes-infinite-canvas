---
name: oneyes-canvas
description: 打开并操作本机 OneYes Canvas 桌面版，用于查阅画布、编辑节点或组织创作流程。
---

# OneYes Canvas

- 使用此插件的 `oneyes_canvas_open` 启动或唤起桌面版。普通「打开 OneYes Canvas」使用 `current`。明确要求新建时使用 `new`，明确要求打开最近画布时使用 `recent`。
- 用 `oneyes_canvas_status` 确认桌面界面已连接。需要在画布上操作时，先核对返回的 `projectId`，再用 `canvas_get_state` 或 `canvas_get_selection` 读取内容。
- 指定已有画布时，先用 `canvas_list_projects` 查找，再用 `site_navigate` 打开对应的 `/canvas/<项目 ID>`。如果目标不明确，请用户选定画布。
- 使用画布工具添加文本、摆放节点和连线。对生成请求先核对用户的模型、参数与参考素材，沿用客户端的确认和任务恢复流程。
- 如启动请求已发出但桌面尚未就绪，先核对状态。不要重复发送新建画布请求或自动重发生成请求。
