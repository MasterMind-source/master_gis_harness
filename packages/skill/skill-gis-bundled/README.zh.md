# GIS 内置技能

[English](README.md) | 中文

Profile 以 bundled 优先级注册白名单允许的标准 Skill 目录。
项目 Skill 可以覆盖同名内置 Skill。
部署在仓库检出目录之外时，将 `GIS_SKILLS_ROOT` 设置为独立 Skill 根目录的绝对路径。

打包配置使用当前配置目录下自己的 `skills/` 目录。可设置 `GIS_SKILLS_ROOT` 以选择其他技能安装目录。原生 DSH 测试覆盖四个正式配置的白名单和诊断技能的显式用户调用。
