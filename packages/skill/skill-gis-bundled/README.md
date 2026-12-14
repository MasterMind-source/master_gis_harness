# GIS bundled skills

English | [中文](README.zh.md)

The Profile registers admitted standard Skill directories at bundled precedence.
Project Skills can override an installed Skill of the same name.
Set `GIS_SKILLS_ROOT` to the absolute path of a standalone Skill directory when
deploying outside the repository checkout.

Packed Profiles use their own `skills/` directory beneath the active Profile. Set `GIS_SKILLS_ROOT` to select an alternate installed directory. The native DSH test exercises the four shipped allowlists and explicit user invocation of the diagnostic Skill.
