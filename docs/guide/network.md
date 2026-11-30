---
title: 网络与代理
description: 导入节点与订阅、配置链式代理与节点纯净度体检，理解三路联网检查、时区与出口变化规则。
group: 开始使用
order: 2
keywords: Clash Mihomo YAML VLESS REALITY ML-KEM SOCKS5 SSH 私钥 住宅 IP 纯净度 雷达 DNS DoH 暂停 断网 代理链 订阅
---
<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/proxy-subscription.jpg" target="_blank" rel="noopener" aria-label="查看原图：添加订阅链接与首次主机下载选项"><img src="../../www/public/docs/screenshots/proxy-subscription.jpg" alt="添加订阅链接与首次主机下载选项" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>添加订阅链接与首次主机下载选项。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/proxy-subscription.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## 导入自己的代理

启动 LadyBox 隔离环境不强制要求先配置代理：未配置代理时环境会以**离线模式**运行（外网默认关闭，绝不回退宿主机直连），支持本地终端、项目开发、`localhost` 预览，以及在「设置 → 模型供应商」通过宿主机单端口安全桥接直连 **Magpie** 等本机模型网关。需要登录官方 Claude 账号、打开 `claude.ai` 或经代理访问外部网络与云端模型时，可从主屏「网络代理」卡片或左下角「设置 → 网络与代理」进入配置。点击「添加来源」，选择导入方式：

| 来源 | 怎么填 |
| --- | --- |
| 订阅链接 | 输入名称和 HTTPS 节点订阅地址。首次尚无可用节点时，可勾选「通过主机网络下载这份订阅」。 |
| 本地 YAML | 拖入或选择导出的 YAML、YML、JSON 文件（单文件不超过 8 MB），或直接粘贴 Clash / Mihomo YAML 内容，核对后点击「导入并验证」。 |
| 手动节点 | 选择 HTTP、SOCKS5 或 SSH，填写服务器、端口和认证信息。SSH 默认端口为 22，用户名必填，支持密码或完整 PEM 私钥认证（加密私钥可填口令，建议同时填写服务器公钥以校验身份）。 |

点击「导入并验证」，进入「节点」标签选择最终出口，再点击「应用代理」（若隔离环境当前正在离线模式下运行，首次启用代理节点时按提示重启环境即可接入受管代理并触发联网检查）。「保存设置」用于保存 DNS、出口变化规则等参数，不能替代「应用代理」；未应用的节点选择仅作为草稿。

在「节点」页中，支持对节点发起非阻塞延迟测速与纯净度体检（可随时取消），识别节点出口归属、住宅 / 机房属性与 Claude / API 连通延迟；「实时连接」雷达按核心服务、认证校验与遥测维度展示隔离环境内的出站与拦截记录。

「导入并验证」仅验证配置语法与核心兼容性，应用节点后仍需核对真实出口：

1. 在「设置 → 网络与代理」点击「验证出口」，通过所选节点发起真实 HTTPS 请求核对出口 IP 与地区。
2. 若环境尚未启动则点击「启动隔离环境」（离线运行中首次启用代理时按提示重启环境），等待宿主机、隔离终端与内置浏览器三路核验通过后，顶栏会显示「已联网」。失败项处理见[为什么应用了节点仍然离线](#为什么应用了节点仍然离线)。

订阅或本地配置必须包含 `proxies` 或 `payload` 节点。Base64 列表、单个 `vless://` 分享链接、Xray / v2rayN 原生 JSON 以及仅引用远程 provider 的配置暂不支持；请先从原客户端导出 Clash / Mihomo YAML。导入仅采用受支持的节点与代理链，不会将订阅里的系统代理、TUN、监听端口或直连规则应用到宿主机或 LadyBox。

常规节点参数由随附 Mihomo 核心校验；VMess / VLESS / Trojan 的旧式 `ws-path`、`ws-headers` 以及 Hysteria2 的 `mport`、`pinSHA256` 字段在导入时会自动规范化。异常节点会被跳过并在来源下显示「查看原因」；若刷新订阅移除了正在使用的节点，系统会保留原配置并提示你切换后再更新。

SSH 节点（`type: ssh`）可将自有 VPS 直接作为固定 TCP 出口，只需开启 SSH 而无需额外部署代理服务端：

```yaml
proxies:
  - name: my-vps
    type: ssh
    server: 203.0.113.10
    port: 22
    username: root
    private-key: |
      -----BEGIN OPENSSH PRIVATE KEY-----
      ...
      -----END OPENSSH PRIVATE KEY-----
    host-key:
      - "ssh-ed25519 AAAA..."
```

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/proxy-manual.jpg" target="_blank" rel="noopener" aria-label="查看原图：手动填写 HTTP / SOCKS5 节点"><img src="../../www/public/docs/screenshots/proxy-manual.jpg" alt="手动填写 HTTP / SOCKS5 节点" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>手动填写 HTTP / SOCKS5 节点。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/proxy-manual.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## 通过本机代理客户端转发

若节点依赖 Xray 等客户端特有协议或握手参数，可将该客户端的本机 SOCKS5 监听作为 LadyBox 上游（连接顺序：`LadyBox → 本机 SOCKS5 监听 → 原客户端所选节点 → 目标网站`）。原客户端需保持运行，并避免其直连规则或自动回退改变预期出口：

1. 在原客户端启用仅监听本机回环的 SOCKS5 端口，记录端口与认证信息。
2. 在 LadyBox 中手动添加 SOCKS5 节点，或导入以下 YAML（将端口 `10808` 替换为实际监听端口，启用认证时补齐 `username` 与 `password`）：

```yaml
proxies:
  - name: local-client
    type: socks5
    server: 127.0.0.1
    port: 10808
    udp: false
```

3. 选择并应用该节点后点击「验证出口」核对结果，再完成隔离环境联网检查。这条路径仍受 LadyBox 受管核心、出口规则与 UDP / IPv6 阻断约束，不会开放隔离环境到宿主机的任意直连。

## 通过中转连接住宅出口

若住宅节点无法直连，在「节点」页切换到「链式代理」，按从入口到出口的顺序选择中转节点，并将住宅节点设为「最终出口」（支持点击「添加中转」配置多跳，节点可跨来源选择）。

应用前核对链路预览（例如 `LadyBox → 中转节点 → 住宅代理 → 目标网站`），目标网站看到的为最终出口 IP。链式组合独立保存，刷新订阅不会覆盖它。

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/network-settings.jpg" target="_blank" rel="noopener" aria-label="查看原图：网络与代理页面及出口变化规则"><img src="../../www/public/docs/screenshots/network-settings.jpg" alt="网络与代理页面及出口变化规则" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>网络与代理页面及出口变化规则。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/network-settings.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## 为什么应用了节点仍然离线

隔离环境启动、代理核心就绪与获准联网是彼此独立的阶段。未配置代理时，隔离环境以离线模式启动并始终保持外网关闭（绝不回退宿主机直连）；应用代理节点后，环境同样先保持业务外网关闭，执行 11 项关键检查，覆盖宿主机出口、隔离终端与内置浏览器三路出口一致性、加密 DNS 解析约束、系统与浏览器时区语言、共享目录边界、宿主管理接口阻断、代理故障熔断、UDP / IPv6 阻断与出口规则。任一关键项失败或缺少证据都会保持业务外网关闭。

出口检测通过所选代理依次读取 `https://ipv4.icanhazip.com/` 与备用 `https://api.ipify.org/` 的公网 IPv4 地址，并对主服务执行两次独立连接探测以识别按连接轮转的动态代理池（两次结果不一致时拒绝放行）。受管代理统一强制关闭节点 UDP（`udp: false`）并锁定 IPv4（`ip-version: ipv4`）。

macOS 宿主机仅从硬件端口选择具有可用 IPv4 的物理出口，不绑定 `utun`、`bridge`、`vmnet`、`lima` 等隧道或虚拟网卡。点击顶栏网络状态或安全评分即可查看具体失败项并重检；离线期间，本地终端、共享项目与隔离环境内 `localhost` 服务仍可正常使用。

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/region-settings.jpg" target="_blank" rel="noopener" aria-label="查看原图：跟随出口 IP 的时区与语言设置"><img src="../../www/public/docs/screenshots/region-settings.jpg" alt="跟随出口 IP 的时区与语言设置" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>跟随出口 IP 的时区与语言设置。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/region-settings.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## 系统镜像的下载网络

首次拉取预烘焙 Debian 13 系统镜像与基础环境准备使用宿主机网络，遵循宿主机系统代理或环境变量，与隔离环境内的业务代理相互独立（因此未配置 LadyBox 代理也可直接完成首次环境创建）：

- **macOS**：读取系统 HTTP / HTTPS / SOCKS 代理及 PAC。
- **Windows**：读取当前用户的系统代理，PAC 与自动检测经 WinHTTP 解析。
- **Linux**：支持代理环境变量、GNOME 手动桌面代理与主机 TUN。

从命令行启动时，目标协议对应的 `HTTP_PROXY`、`HTTPS_PROXY` 优先于系统设置，`ALL_PROXY` 作为缺省代理，遵循 `NO_PROXY` 例外；这些宿主机变量不会传入隔离环境。主机代理不可用时下载会报错停止，不静默回退直连。隔离环境内的所有进程与环境工具更新则严格仅经 LadyBox 已应用的托管代理出站（离线或未配置代理时工具更新自动禁用、永不回退宿主机直连）。

## 时区、语言与出口规则

在「设置 → 语言与时区」中可开启或关闭「跟随出口 IP 的时区」，并手动指定系统语言（`locale`）与浏览器首选语言（`Accept-Language`）。自动时区经所选代理查询出口位置并同步 IANA 时区，绝不使用宿主机位置替代；手动选择的语言与时区不会被节点切换覆盖。

「设置 → 网络与代理」中的「IP 变化规则」按最终出口节点独立保存，支持静态 IP，以及动态 IP 的同一城市、同一州 / 省、同一国家 / 地区或不限地区（受限国家 / 地区除外）。切换最终出口节点会自动恢复该节点已绑定的基准；同一节点意外变更出口 IP 时会立即暂停外网，需你确认后手动更新基准。

中国大陆、香港、澳门及高风控 / 受限国家与地区（`CN`、`HK`、`MO`、`RU`、`BY`、`KP`、`IR`、`SY`、`CU`）出口始终禁止放行，静态 IP 与不限地区模式均不可豁免。勾选「将机房 / VPN 出口视为阻断项」后，识别为已知数据中心或常见 VPN ASN 的出口同样会被阻断。地理归属库与周期采样可能存在误差，固定出口仍需依赖代理服务本身保证。

## 暂停、恢复和网络切换

点击顶栏或状态面板可随时手动暂停外网。暂停会立即切断所有外部连接，同时保留离线终端与文件操作；重启应用或刷新订阅不会解除手动暂停状态。

后台会定期核对出口 IP 与环境配置，并在短期网络授权到期前自动续期。宿主机切换 Wi-Fi 或网络接口后，LadyBox 会重新绑定物理网卡并触发完整复检（首次 15 秒后尝试，失败后依次按 30、60、120、240、300 秒退避），全部关键项通过后自动恢复；此前手动暂停的环境需由你主动点击恢复。

## DNS 与诊断

隔离环境业务 DNS 统一经所选代理转发为加密 DoH，不回退宿主机 DNS；LadyBox 不修改宿主机系统代理或 TUN，也不影响本机其他代理客户端。

在「设置 → 网络与代理 → 诊断」可查看代理核心状态、重启核心或更换独立监听端口。端口冲突时选择未占用端口并按提示重启环境即可，详见[节点已应用但无法联网](troubleshooting.md#节点已应用但无法联网)。

### VLESS REALITY 握手失败

若 VLESS + TCP + REALITY 节点导入校验通过但真实 HTTPS 请求报 `REALITY authentication failed`，先逐项核对服务器、端口、UUID、SNI、指纹、flow、公钥与 short-id。参数一致时，可参考 [Mihomo 官方 TLS 文档](https://wiki.metacubex.one/config/proxies/tls/#reality-optssupport-x25519mlkem768)，仅对该节点保留原配置并在 `reality-opts` 中补充：

```yaml
reality-opts:
  public-key: <原节点公钥>
  short-id: <原节点 short-id>
  support-x25519mlkem768: true
```

放回完整 YAML 重新导入应用后再次验证出口。请勿对所有节点批量改写参数，也不要关闭证书校验或放宽出口规则。
