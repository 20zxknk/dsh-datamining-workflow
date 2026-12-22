# Diagrams · 图示

Both diagrams are authored as editable Mermaid sources and rendered to SVG and PNG.

| File | Question it answers |
|---|---|
| `mode-flow.mmd` · `mode-flow.png` | How does the mode start, run one stage, reject invalid work, retry or advance? |
| `module-map.mmd` · `module-map.png` | Which packages, scoped plugins, host services and workspace files make up the mode? |
| `stage-contract.mmd` · `stage-contract.png` | For every `order = 1…6`, what goes in, which hard checks must pass, and which artifact comes out? |

中文：`mode-flow` 展示启动与阶段闭环；`module-map` 展示安装包、Preset 作用域、基础运行时和持久化文件之间的关系；`stage-contract` 横向对照六个 order 的输入、硬验收与输出。

Render the `.mmd` files with any Mermaid 10+ renderer using the `base` theme and a CJK-capable font such as Microsoft YaHei. The checked-in SVG and PNG were rendered through local Mermaid 12 and headless Chrome.
