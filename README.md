# DSH 待清理

**在 DeepSeek Harness 右侧工具面板里，一次查看闲置会话和临时文件。** 启动后检查一次，运行中每天更新候选。你可以分别预览和确认清理。

[下载最新安装包](https://github.com/mycx123/dsh-cleanup-review/releases/latest) · [反馈问题](https://github.com/mycx123/dsh-cleanup-review/issues)

## 安装

适用于 **Windows 10/11 上的 DeepSeek Harness 桌面版**。实测环境为 Windows 11、DeepSeek Harness 0.2.2-rc.5、Better Sidebar 0.33.0。请先在 DSH 插件中安装并启用 [Better Sidebar（侧边栏增强）](https://github.com/omdsh-dev/DSH-better-sidebar)。

1. 打开 **DeepSeek Harness → 插件 → 添加插件**，粘贴下面的安装地址。
2. 安装并启用 **dsh-cleanup-review**。
3. 打开右侧工具面板，点 **待清理**。侧栏较窄时可在 **更多** 里找到它。

```text
https://github.com/mycx123/dsh-cleanup-review/releases/download/v0.1.1/dsh-cleanup-review-0.1.1.tgz
```

如果需要离线安装，在 [Releases](https://github.com/mycx123/dsh-cleanup-review/releases/latest) 下载 Assets 里的 `dsh-cleanup-review-0.1.1.tgz`，再把本地文件路径填到添加插件框。也可解压安装包，添加其中包含 `package.json` 的 `package` 目录。

## 怎么用

| 列表 | 什么时候出现 | 如何处理 |
| --- | --- | --- |
| **长期未聊天的会话** | 可筛选距你最后一条消息满 7、15 或 30 天的会话，默认 30 天。只打开查看，闲置天数照常计算。 | 勾选未归档会话后确认归档。勾选已归档会话后预览并确认删除。 |
| **临时文件** | 已登记的文件距最近一次记录的使用时间满 30 天。 | 选中一个文件可「保留」到工作区的正式位置，也可勾选多项预览并确认移到 Windows 回收站。 |

页签里的「刷新」会重新读取候选。已置顶、仍加载或关联启用中定时任务的会话会标明原因，暂不可清理。

### 登记临时文件

在交代任务时可以直接说：

> 把这次的一次性脚本、测试下载和转换中间文件登记为临时文件。

助手会使用 `managed_temp` 登记文件，按会话和任务存放在工作区的 `.dsh-tmp/<会话ID>/<任务ID>/`。已有文件可以指定路径，经你确认后移入并登记。DSH 能观察到的文件操作会更新时间，命令行或外部程序处理时可用 `managed_temp touch` 记录使用时间。

## 清理范围与恢复

- **会话删除不可撤销。** 删除范围是选中会话的聊天日志和显示缓存。子会话、附件和临时快照保留。确认后会重新核对会话状态，避免删除刚发过消息或重新加载的会话。
- **临时文件可从 Windows 回收站恢复。** 清理前会比对文件版本，跳过已经变化的文件。「保留」需要填工作区内的相对文件路径，目标目录须已存在，目标文件名须可用。
- **两项单独确认。** 可以只清临时文件，也可以只删会话。每日检查只列出候选。

## 开发与测试

在仓库根目录使用 Node.js 24 运行测试：

```sh
node --test --test-isolation=none review.test.js temp-store.test.js
```

## 第三方代码

会话删除引擎来自 [dsh-cache-cleaner v0.5.1](https://github.com/strikesuitzero/dsh-cache-cleaner)，按其 [MIT 许可证](vendor/dsh-cache-cleaner/LICENSE) 分发。
