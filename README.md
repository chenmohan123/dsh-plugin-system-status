# dsh-plugin-system-status

[![npm version](https://img.shields.io/npm/v/dsh-plugin-system-status.svg)](https://www.npmjs.com/package/dsh-plugin-system-status)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）插件。在普通会话输入框下方显示 **CPU、内存、GPU、显存和 GPU 温度** 的实时读数。左侧栏的「系统状态」打开历史曲线和磁盘容量。读数来自运行 DSH Host 的机器。

A DSH plugin that shows live readings for the machine running the DSH Host. Open **System status** in the left sidebar for CPU, memory and NVIDIA GPU trends, plus disk capacity. Install `dsh-plugin-system-status` from **Plugins → Add plugin**.

<p align="center"><img src="icon.svg" width="96" height="96" alt="System status icon"></p>

## 功能

- **实时读数**位于普通会话输入框下方，首页欢迎界面可通过侧栏访问历史页。收到采样后状态灯才变绿。断流时自动重连，并标记保留的旧读数。点击或键盘激活状态条可以打开历史页。
- **历史曲线**支持近 1 小时、6 小时、24 小时和 7 天。使用率纵轴固定为 0–100%，GPU 温度固定为 0–100℃。历史页还显示各固定磁盘的容量和已用空间。
- **时间轴**保留完整查询窗口。长区间标出日期，图表按采样覆盖保留可辨别的空档。可用鼠标、触屏或键盘查看分桶读数。
- **降级**时显示对应的缺失状态。`nvidia-smi` 或个别 GPU 指标不可用时，其他指标照常。历史目录不可写时显示提示，实时采样继续运行。

## 安装

**从 npm 安装**。在 DSH 里打开 **插件 → 添加插件**，输入 `dsh-plugin-system-status` 后安装。也可以将这个包名作为 `target` 传给 `plugin_manager` 的 `install_bundle`。

**从本仓库（开发或自定义用）**：

1. 克隆仓库到本地：
   ```powershell
   git clone https://github.com/chenmohan123/dsh-plugin-system-status.git
   ```
2. 在 **插件 → 添加插件** 选择仓库目录，或在 `install_bundle` 的 `target` 里传该目录的绝对路径。
3. 按安装结果提示加载插件。打开已有会话查看实时条，从左侧栏进入历史页。

包名是 `dsh-plugin-system-status`（发布在 npm），`cordis.patch.yml` 里的行 id 是 `system-status`。

`0.1.5` 支持 DSH `^0.3.0-rc.1 || ^0.4.0-alpha.1`，由 DSH 提供 Node 和 React。升级到 DSH `0.4.0-alpha.1` 后，如果 `0.1.4` 显示「不兼容」，请安装兼容版本，或按上面的步骤从本地仓库安装。无需迁移历史数据。

## 数据与实现

| 指标 | 来源 |
|---|---|
| CPU 利用率（总 / 每核） | Node `os.cpus()` 两次差分 |
| 内存已用 / 总量 | `os.totalmem()` / `os.freemem()` |
| 磁盘已用 / 总量 | 每分钟通过 Windows `DriveInfo` 查询本地固定盘，采样读取缓存 |
| GPU 利用率、显存、温度和功耗 | 常驻一个 `nvidia-smi --loop-ms=3000` 子进程，选用其输出中索引最低的 GPU |

- **采样**每 3 秒一次。Host 通过同源 `/dsh-system-status/stream` 推送实时读数。历史查询由 `/dsh-system-status/history?range=1h|6h|24h|7d` 提供。
- **持久化**按样本本地日期追加到 `%DSH_HOME%/system-status/YYYY-MM-DD.jsonl`，默认目录为 `~/.dsh/system-status/`。查询覆盖最近 7×24 小时，逐行校验和聚合，最多返回 300 个时间桶。图表标明桶平均值，并记录桶内的断档。为避免切换时区后误删，清理会等整份日期文件确定超出留存范围。旧版历史无需迁移。
- **访问控制**沿用 DSH 的路由认证，仅允许已验证的所有者读取。插件通过 DSH 现有监听器提供指标，监听地址取决于 DSH 的部署配置。接口包含指标、时间戳和磁盘标识。
- **运行时**使用 Node 内置模块和宿主提供的 React。图表为 SVG。

## 限制

- **GPU 数据仅支持 NVIDIA**。需要让 DSH Host 能运行 `nvidia-smi`。温度读数来自 GPU。
- **历史只在 DSH 运行时采样**。DSH 关闭、休眠、关机期间没有数据。
- **采样频率与保留期是代码常量**（3 秒 / 7 天），暂未暴露成配置项。
- 磁盘容量采集仅支持 Windows。本次在 Windows 11 和 NVIDIA 显卡上验证。

## 开发

可以用 Node.js 24 或 26 运行单测。

```powershell
node --check client.js
node --check index.js
node --test
```

单测覆盖采样、历史聚合与留存、实时连接和历史面板逻辑。要运行已安装 DSH 的宿主集成测试，用 DSH 的 Node 运行时执行 `--test test/dsh-host.integration.test.js` 并设置 `DSH_SYSTEM_STATUS_INTEGRATION=1` 和 `DSH_INSTALL_DIR`。测试用 DSH 自身的版本检查器验证插件声明和兼容范围边界，再用临时目录和独立回环端口验证历史接口认证、实时首帧、撤销会话后关闭流和插件卸载后的清理。

目录结构：

```
index.js              Host 半：装配采样、历史存储与路由
host/gpu.js           nvidia-smi 常驻采样源
host/sampler.js       CPU / 内存 / 磁盘 / GPU 样本组装
host/history.js       按天 JSONL、保留期、分桶聚合与降采样
host/routes.js        SSE 与历史查询路由
client.js             Client 半：侧栏图标、实时读数、历史页（手绘 SVG 图表）
locale/*.json         插件在 Plugins 页的标题与详情
docs/DETAIL.md        插件详情页文案
docs/superpowers/     设计文档与实现计划
test/                 单测
icon.svg              插件图标
```

## 许可

[MIT](LICENSE) © 2026 陈默涵 (chenmohan123)
