---
title: 一眼看清 Git 工作区的改动
type: note
category: ''
tags: [Git, 命令行]
created: 2026-01-18
updated: 2026-01-18
deleted: false
---
提交前，我用这一条命令同时检查当前分支和改动清单。它只读状态，不会修改文件。

```bash
git status --short --branch
```

第一行是分支名。下面每行的第一列表示暂存区，第二列表示工作区。看到 `??` 时，先确认那是不是需要提交的新文件。
