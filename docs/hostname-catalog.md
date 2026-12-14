# 隔离环境主机名公开硬件型号库

`hardware.csv` 收录来自各厂商公开产品目录的真实 PC / 主板型号名称，以及由此派生的紧凑型主机名简称。文件中不包含序列号、服务标签、MAC 地址、用户身份、驱动二进制文件或宿主机硬件清单；所有简称均为项目定义的缩写，并非厂商出厂预设的计算机名。

2026-11-13 快照共包含 **1,593 条型号记录**与 **1,181 个唯一简称**：

| 厂商 | 记录数 | 来源 |
| --- | ---: | --- |
| Lenovo | 506 | [商用部署目录（Commercial deployment catalog）](https://download.lenovo.com/cdrt/td/catalogv2.xml) |
| Dell | 499 | [官方驱动包目录（Official Driver Pack catalog）](https://www.dell.com/support/kbdoc/en-us/000122176/driver-pack-catalog) |
| HP | 551 | [官方驱动包矩阵（Official Driver Pack matrix）](https://hpia.hpcloud.hp.com/downloads/driverpackcatalog/HP_Driverpack_Matrix_x64.html) |
| ASRock | 37 | [官方主板产品页（Official motherboard product page）](https://www.asrock.com/mb/index.asp) |

原始型号名称仍归属各自制造商，本项目不重新分发任何驱动程序或营销文案。`hostname-sources.json` 记录了来源 URL、输入文件哈希、快照日期、条数统计以及 CSV 哈希值。主板条目维护于 `scripts/data/hostname-boards.json`。目录规模仅反映上述公开数据源的覆盖范围，不代表当前销量或市场份额。

## 命名规则

创建新环境时，从以下五个等概率槽位中随机抽取一种命名样式：

- `DESKTOP-` 后接 7 位随机大写字母/数字。
- `LAPTOP-` 后接 7 位随机大写字母/数字。
- 2 个槽位：紧凑型 PC 型号简称 + 6 或 7 位随机字母/数字。
- 1 个槽位：主板型号简称 + 6 或 7 位随机字母/数字。

硬件型号风格的主机名会随机采用全大写或全小写。简称最长 7 个字符，确保完整主机名不超过通用的 15 字符上限。所有随机选择均通过 `crypto/rand` 完成，数字与字母抽取采用拒绝采样（rejection sampling）以消除取模偏差。生成的主机名仅作公开标识用途，不作为认证凭据。

该策略融合了常见默认计算机名样式与源自硬件型号的自定义命名风格。其中 `DESKTOP-` 命名样式可参见 [Dell 官方说明文档](https://www.dell.com/support/kbdoc/en-us/000137111/computer-name-shows-as-desktop-xxxxxx-on-dell-systems-that-ship-with-windows-10)。主板型号并不决定机器的实际主机名；随机采样的名称也不代表其 SMBIOS、CPU、操作系统或真实物理硬件。该生成器用于内置的 Debian 13 ARM64 隔离环境，不按操作系统筛选特定硬件配置。既有已持久化的主机名会继续保持有效与稳定。

全部数据均随程序静态嵌入：创建环境时不发起网络请求、不探测宿主机硬件、不安装任何驱动；若内置目录数据格式损坏则会直接报错。

## 更新数据目录

按来源清单中记录的 URL 下载上述三份 XML 目录。Dell 与 HP 发布的是 CAB 归档包，请仅使用可信解压工具提取其中的 XML，切勿运行其驱动安装包。修改主板清单 JSON 前，请先对照厂商官方页面核实主板型号名称。

在仓库根目录中，使用本地已下载的 XML 副本运行更新脚本：

```sh
python3 scripts/update-hostname-catalog.py \
  --lenovo /path/to/lenovo.xml \
  --dell /path/to/DriverPackCatalog.xml \
  --hp /path/to/HPClientDriverPackCatalog.xml \
  --snapshot-date YYYY-MM-DD
```

该脚本仅依赖 Python 标准库，不发起任何网络请求；它会拒绝 XML 实体与 `DOCTYPE` 声明、限制输入大小、对型号记录去重，并将 `hardware.csv` 与 `hostname-sources.json` 确定性地写入 `internal/guestidentity/`。完成后请复核生成的型号名称与简称、同步更新上方的快照统计数字，并运行 `go test ./internal/guestidentity` 验证通过。
