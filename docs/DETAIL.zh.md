# 先想一步 · Think Ahead

> **重要提醒：会额外消耗 token。** 每次 AI 回复完成、插件首次生成候选时，都会额外调用一次模型；每次双击 `Tab` 换一句也会再次调用。请求使用当前会话最近一次回复所用的模型（取不到时回退 Host 默认模型），会计入 Harness 用量与费用。按一次 `Tab` 填入已有候选不会再调用模型。关闭或卸载插件即可停止额外调用。

![Think Ahead 交互流程示意](preview.svg)

## 功能

- 在输入框原有占位符位置内联显示下一句候选，不额外弹面板。
- 按一次 `Tab` 把候选填入输入框，只作为草稿，不发送。
- 500 毫秒内连按两次 `Tab` 清空当前候选，显示“正在生成下一句…”和转圈指示，新候选就绪后自动填入并保持焦点。
- 输入框有内容（包括空白字符）或用户修改过候选后，插件不会覆盖草稿；生成期间开始输入会取消自动填入。
- 生成失败、取消或模型不可用时恢复原始占位符。

## 兼容与实现

- 已在 DeepSeek Harness 0.4.1-alpha.2（Windows，Web GUI）验证：占位符候选、`Tab` 填入、双击 `Tab` 换句、自动填入、草稿保护。
- 适配 0.4.x 的会话快照：按 `ChatSnapshot.order` 的顺序读取 `nodes` 键值存储中的用户消息与 `assistant-step`，从 `turn-tail` 的用量路由取最近一次回复使用的 provider/model；忽略隐藏节点和未完成步骤。旧版 `ChatView.legacy.nodes` 仍可用。
- 依赖 `conversation.input.placeholder`、`conversation.composer.dock` 槽位和 `ctx.llm.stream()`。
- Host 端只注册同源路由 `/think-ahead/api/suggest`；不使用原生二进制、外部服务或遥测。
- 只读取当前会话最近的对话片段来生成候选，不读取其他会话或本地文件；关闭、刷新、切换会话或开始输入会中止进行中的请求。
