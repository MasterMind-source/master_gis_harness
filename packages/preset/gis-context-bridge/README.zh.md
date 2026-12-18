---
description: "组合 GIS 工作台的上下文与能力发现。"
kind: "package-reference"
---

# @deepseek-ai/dsh-gis-context-bridge

[English](README.md) | 中文

对已授权会话，步骤前钩子将 RPC 核验后的选择快照作为数据写入上下文消息并记入日志。用户文本和附件名不能提供此类快照。

工作台在系统提示段落中注册固定 GIS 规则。步骤前钩子为已授权 Session 选择有界事实。事实发生变化或从当前历史消失时，附加一条用户角色消息。部署方可提供可信的 Session 级候选与授权来源，以提供绑定文件修订的 CRS 和范围观测。没有观测时，这些字段标为未知。授权撤销会替换模型可见历史中的旧桥接消息，原始已提交事件仍保留在 Session 日志。

将 `GIS_DOCTOR_SNAPSHOT` 设为该 Profile 原子发布的 `gis-doctor --json` 报告的绝对路径。桥接使用报告的修改时间及所配置的 TTL，默认 60 秒。能力发现不返回过期的就绪值。MCP 工具必须同时通过 Profile 白名单检查并处于注册状态。技能可见性遵循工作台模型白名单与原生技能调用策略。
