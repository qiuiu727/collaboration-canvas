# 协作画布 Antigravity 插件

请使用协作画布「接入状态」生成登记包。Windows 已核对 Antigravity 桌面应用 2.37.0，实际桌面登记、唤醒和回传需分别验收。

## 自动登记

- 测试新会话时，可在画布生成待登记配对包后点击「创建隔离工作区」。画布把项目级插件准备到自身数据目录中的新工作区。用 Antigravity 打开这个工作区，再进入测试会话；空闲唤醒的 Sidecar 仍单独配置。
- 获授权后，在隔离测试工作区按包内的安装位置说明放置插件，在 Antigravity 的 Customizations → Installed 检查加载情况。插件脚本需要能从 Antigravity 启动本机 `node`。 [Antigravity 插件文档](https://antigravity.google/docs/plugins/#manual-plugin-installation)
- 要检查提及菜单，输入 `@collab-canvas`，选择匹配的插件并确认输入框出现插件标签。 [Antigravity 提及菜单](https://antigravity.google/docs/at-mentions/)
- 在要登记的现有会话中，清空编辑框，再原样单独发送画布提供的 `协作画布确认登记 <确认编号>`。这一条消息请只保留短语和编号。钩子取得宿主提供的当前 UUID，将确认编号和 UUID 提交给本机画布，并以本地提示结束本轮。回到画布查看登记结果。 [会话编号钩子](https://antigravity.google/docs/hooks/#preinvocation)
- 同一工作区可并列放置多个画布节点的登记包。每个包按自己的插件名、MCP 服务和 Sidecar 标识安装。替换某个节点的登记包前，先在画布解除该节点的旧配对。

## 手动配对

- 已有手动流程可使用独立的 `collab-canvas-identity`。安装在隔离测试工作区并单独发送 `协作画布 显示会话编号`。将本地提示显示的 UUID 填入画布，再生成完整插件。 [会话编号钩子](https://antigravity.google/docs/hooks/#preinvocation)
- 生成包已填写本机 MCP 配对信息。插件以本机 Node.js 启动 stdio MCP 代理，代理仅向配对的回环地址转发。 [插件路径变量与 MCP 配置](https://antigravity.google/docs/build-plugins/#plugin-path-variables)
- 手动配对包在画布绑定 UUID 后，可在反重力会话使用 `/collab-canvas 登记` 显式调用技能并检查 `canvas_register` 的回执。登记、领取和回复时，钩子将 Antigravity 提供的当前会话 UUID 填入工具参数。 [插件技能](https://antigravity.google/docs/plugins/) · [生命周期钩子](https://antigravity.google/docs/hooks)

## 从会话发起协作

登记后，从画布「接入状态」复制发起短语，在同一个 Antigravity 桌面会话中单独原样发送，再回到画布点击「选为发起会话」，将运行方式设为「真实运行」，手动点击「开始真实协作」。请求正文仅包含短语编号和当前会话 UUID。

## 桌面空闲唤醒

项目级插件可以先完成登记。需要空闲唤醒时，首选把同一配对包中的 Sidecar 单独安装到 Antigravity 的全局 Sidecar 目录，继续在项目工作区加载插件、钩子和 MCP。已有全局插件部署也可按兼容方式启用随包 Sidecar。两种方式所用的配置键、数据目录和日志位置以本包末尾的安装步骤为准，同一配对只启用一种。 [Sidecar 发现和标识](https://antigravity.google/docs/sidecars/#configuration) · [Sidecar 运行目录](https://antigravity.google/docs/sidecars/#runtime-data)

先将生成的 `canvas-wake.json` 放入所选的 Sidecar 数据目录，再在 Antigravity 启用 Sidecar。也可以通过该 Sidecar 的专用环境变量提供配对信息。如果先启动，工作进程会等待有效配置最多约两分钟。唤醒令牌由画布发放，作用限于该会话。

自动登记包的 `canvas-wake.json` 由画布按唤醒令牌选择已经登记的会话。旧版手动配对的配置继续按预填 UUID 检查唤醒回执。

如果本机画布拒绝配对，使用数据文件启动的 Sidecar 会暂停轮询，等待约两分钟。等待期间可在同一 Sidecar 数据目录中放入对应插件包的有效 `canvas-wake.json`。超时后请核对配对并重新启用 Sidecar。

Sidecar 调用官方 `agentapi send-message` 唤醒配置中的会话。新版通知包含交付编号和该节点的 MCP 服务名。旧版固定插件继续识别原有的一行通知。命中的插件在 `PreInvocation` 向本机画布确认交付，首次提示领取；收到完成回执后结束本轮。在 `PreToolUse` 为同一交付的 `canvas_claim` 和 `canvas_complete` 分别申请本次调用的回执，并拒绝该轮其他工具。限制作用于 Antigravity 提交给钩子审核的工具调用。插件出现在提及菜单时，可以继续测试登记、钩子和回传。请使用同一导出包的插件和 Sidecar。 [Google Sidecar 发送接口](https://antigravity.google/docs/sidecars/#agentapi) · [Google 工具钩子](https://antigravity.google/docs/hooks/#pretooluse)

画布分别记录唤醒命令结果、实际领取和完成回执。新导出 Sidecar 调用 `agentapi` 前先向 0.2.13 或更新的画布确认本次唤醒。确认响应丢失后可用同一编号补取，已确认的唤醒只交给同一工作进程。只有明确未启动命令时，才允许按同一任务编号重试。提交结果不明确时，画布继续等待领取或超时。

本包在同一派发回合核对 `canvas_claim` 和 `canvas_complete` 的调用并取得一次性证明后，向 Antigravity 请求按宿主默认策略自动批准该调用。宿主继续执行显式工具规则。运行监控会显示工具已核对及实际领取或回传。如果宿主仍打开审批窗口，可在测试会话中检查适用的工具规则。 [Antigravity 工具钩子](https://antigravity.google/docs/hooks/#pretooluse) · [Antigravity 工具规则](https://antigravity.google/docs/permissions/#supported-actions-and-matching-rules)

验收时先检查桌面插件能登记，再在已空闲且用户允许的测试会话发一个无项目数据的任务。检查目标 UUID 未变化、只唤醒一次、工具自动领取、最终结果确实回到画布，并确认没有把已过期的派发再次唤醒。
