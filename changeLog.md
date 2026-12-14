# 更新日志

## 2.0.9

- 优化内置 Native Wrapper 加载机制：改为被动 `process.dlopen` 观察 + `StarWand` 优先 + 3 秒宽限期兜底，并在确认 `BuddyService` 就绪后再固化会话，彻底消除冷启动竞态与共存冲突，支持会话失效/切换账号自动重建。
- 适配 QQNT `9.9.37-54395` 内核 ABI：`QQLevel` 新增 `penguinNum`（256 级企鹅图标）及 `isHideQQLevel` 隐藏等级识别；`delDoubtBuddyReq` / `setBlock` / `isBlocked` 统一传 UID 修复大 QQ 号 `int32` 溢出；严格校验所有 N-API 数字参数并修正 `sendMsg` `msgId`/`guildId` 与 `Uint8Array` `sig` 传参。
- 强化业务状态机与并发控制：普通/被过滤申请同步增加尾随补扫防止启动恢复与高并发吞请求；修复 `unreadCnt=0` 轮询风暴、`Number(null)===0` 误判、`notifyThenBlock` 异常分支及队列/回复去重；移除 IPC 热路径同步读盘并优化 `fs.watchFile` 自写去重与日志裁剪脱敏。
- 优化设置页 GUI：修复与 `qwqnt-hako` 分隔线叠层、挂载竞态、清空等级误存 0 级与 `Escape` 关闭弹窗问题，新增调试日志开关、后端就绪状态徽章与历史记录拉黑状态展示。

## 2.0.8

- 公开项目与插件包统一命名为 `qwqnt-level-guard`，内部数据 ID 保持兼容。
- 将经过实测的自包含底层实现设为正式主线。
- 首次安装时总功能开关默认关闭，避免误处理好友申请。
- 支持按 QQ 等级自动拒绝好友申请。
- 支持独立控制临时回复、被过滤申请处理和自动拉黑。
- 增加 QQ 风格等级图标与已处理记录窗口。
- 回复文本框支持内容自适应、纵向拖动、实时字数与行数统计。
