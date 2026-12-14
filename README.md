# QQ 好友等级过滤

基于 [QwQNT](https://qwqnt-community.github.io/docs/) 的 QQNT 好友申请自动处理插件。
插件会被动监听新的好友申请，读取申请人的 QQ 等级，并按照设置选择是否发送临时回复、拒绝申请以及加入黑名单。普通申请与 QQ 风控归入“被过滤消息”的申请均可处理。

> [!IMPORTANT]
> 是否厌倦了被莫名其妙的小号添加好友骚扰？是否厌倦了被好友申请淹没的痛苦？那么 这就是你寻找的答案。
> 
> 首次安装时总功能开关默认关闭。请先完成等级门槛、回复文本和拉黑选项设置，确认无误后再手动启用，避免误处理好友申请。

## 功能

- 按 QQ 等级过滤新的好友申请。
- 支持普通申请和“被过滤消息”中的申请。
- 自动回复、自动拉黑均可独立开启或关闭。
- 临时回复失败时继续执行拒绝和可选拉黑。
- 使用企鹅、皇冠、太阳、月亮和星星展示等级门槛。
- 回复文本框支持自动保存、纵向拖动、字数与行数统计。
- 保存最近 500 条已处理记录，包括头像、昵称、QQ 号、等级、申请时间、处理时间、拉黑状态、回复内容和发送状态。
- 设置页支持查看后端就绪状态并一键开关调试日志，配置修改后立即生效，也支持从磁盘热重载。

## 界面预览

<!-- GUI 图片 1：设置页面。上传图片后，将下面一行替换为实际图片链接并取消注释。 -->
<img width="679" height="790" alt="QQ 好友等级过滤设置页面" src="https://github.com/user-attachments/assets/3a13f2e4-6d8c-42e2-80f7-36741114d5a0" />

<!-- GUI 图片 2：已处理记录窗口。上传图片后，将下面一行替换为实际图片链接并取消注释。 -->
<img width="795" height="814" alt="QQ 好友等级过滤处理记录" src="https://github.com/user-attachments/assets/faa20716-6beb-424f-8eea-b4d1deefb00d" />

## 工作方式

```text
收到好友申请
  → 解析 UID 与 QQ 号
  → 查询 QQ 等级
  → 等级不低于门槛：保留申请
  → 等级低于门槛：可选临时回复 → 拒绝 → 可选拉黑 → 写入处理记录
```

门槛采用“低于时处理”的规则。例如设置为 `32`：

- 31 级及以下：触发处理。
- 32 级及以上：保留申请。
- 无法查询等级：默认保留，防止误拒绝。

## 前置插件

请先安装并启用：

- [`qwqnt-hako`](https://github.com/qwqnt-community/qwqnt-hako)
- [`qwqnt-ipc-interceptor`](https://github.com/qwqnt-community/qwqnt-ipc-interceptor)

## 测试环境

- QQNT **9.9.27-45758**
- QQNT **9.9.37-54395**

## 安装

1. 确认 QwQNT、`qwqnt-hako` 和 `qwqnt-ipc-interceptor` 已安装并启用。
2. 从 [Releases](https://github.com/MoAccelerator/qwqnt-level-guard/releases/latest) 下载最新版本。
3. 按 QwQNT 的插件安装方式导入压缩包，或解压到 QwQNT 插件目录。
4. 完全退出并重新启动 QQNT/QwQNT。
5. 打开 QQ 设置中的“QQ 好友等级过滤”。
6. 设置等级门槛、回复内容和拉黑选项。
7. 最后手动开启“启用好友等级过滤”。

## 处理记录与数据文件

插件数据保存在 QwQNT 配置目录中的：

```text
qwqnt-storage/configs/qwqnt-level-guard/
├─ config.json   # 用户配置
├─ state.json    # 已处理申请去重状态
├─ history.json  # 最近 500 条处理记录
└─ guard.log     # 运行日志
```

`history.json` 可能包含申请人的 QQ 号、UID、昵称、等级和回复文本。公开日志或提交 Issue 前，请先检查并遮盖不希望公开的信息。

头像由 QQ 公共头像地址按 QQ 号加载；插件不上传配置文件、处理记录或日志。

## 常见问题

### 临时回复显示发送失败

QQ 可能因为陌生人消息限制、账号风控或临时会话策略拒绝消息。插件会记录“发送失败”，但仍继续拒绝和可选拉黑。

### 被过滤申请没有处理

确认“一并处理被过滤申请”已开启。插件只处理新的或 QQ 标记为未读的记录，不会批量处理全部历史申请。

### 为什么查不到等级时不拒绝

这是默认安全策略。UID 到 QQ 号的转换或资料接口可能暂时不可用，直接拒绝可能产生误伤。

## 从源码构建

### 环境要求

- Node.js 20 或更高版本
- pnpm 11
- 可用的 QwQNT 开发环境

### 构建命令

```bash
pnpm install
pnpm typecheck
pnpm build
```

构建完成后会在项目根目录生成 `qwqnt-level-guard.zip`。

QQNT 内部接口可能随 QQ 版本变化。如果升级 QQ 后功能异常，请提交 Issue，并附上已脱敏的日志、QQNT 版本、QwQNT 版本和插件版本。

## 开源协议

本项目由 [MoAccelerator](https://github.com/MoAccelerator) 开发，并使用 [MIT License](LICENSE) 开源。
