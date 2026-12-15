# flux-orbit-xray

在 **Flux Orbit（Deploy with Git）** 的单 HTTPS 端口上运行 Xray-core，提供一次性测试用 **VLESS** 节点。

## 为什么不是裸 TCP 31001

Flux Orbit 只暴露一个 `APP_PORT`（默认 3000），对外是 `https://<app>.app.runonflux.io`（443）的 HTTP(S) 反代，并且健康检查会请求 `GET /` 要求 2xx。裸 TCP / UDP 端口（如 31001）在这条路径上不可达。

因此本仓库用一个很薄的 Node 外壳：

- `GET /` → `200 ok`（过 Orbit 健康检查）
- `WS_PATH`（默认 `/ws`）的 WebSocket Upgrade → 转发给本机 Xray 的 **VLESS + WebSocket** 入站（127.0.0.1:31001）
- `XHTTP_PATH`（默认 `/xhttp`，含 Xray 自动追加的 `/xhttp/<session>/0`）→ 转发给本机 Xray 的 **VLESS + XHTTP** 入站（127.0.0.1:31002）
- TLS 由 Orbit 边缘提供，Xray 入站只监听 `127.0.0.1`

## 文件

| 文件 | 作用 |
|---|---|
| `flux.json` | Orbit 配置：`plan: free`，`appPort: 3000` |
| `package.json` | `start: node index.js`；`postinstall`/`build` 触发下载 Xray |
| `scripts/fetch-xray.js` | 按平台/架构从 XTLS/Xray-core Releases 下载预编译二进制到 `bin/`（幂等） |
| `index.js` | HTTP 外壳 + 转发 + 拉起 Xray 子进程（异常退出自动重启） |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `APP_PORT` | `3000` | 外壳监听端口，需与 Orbit 的 App port 一致 |
| `XRAY_CONFIG` | 内置默认 UUID | 兼容原任务给定的 JSON；只读取第一个 inbound 的 `clients[].id`、`decryption`、`outbounds` 与 `log.loglevel`，inbound 传输层会被改写为 WS/XHTTP |
| `XRAY_UUID` | `41ba9538-6d4e-4b22-a327-cee6626869d8` | 未设置 `XRAY_CONFIG` 时使用的 UUID |
| `XRAY_WS_PATH` | `/ws` | WebSocket 路径 |
| `XRAY_XHTTP_PATH` | `/xhttp` | XHTTP 路径前缀 |
| `XRAY_VERSION` | latest | 可选，指定 Xray 版本（如 `v26.11.9`） |
| `DEBUG_PROXY` | 未开启 | 设为 `1` 打印代理请求日志 |

## 客户端配置（部署后把 `SERVER` 换成 `https://<app>.app.runonflux.io` 的域名）

### VLESS + WebSocket + TLS（443）

```json
{
  "log": { "loglevel": "warning" },
  "inbounds": [{ "listen": "127.0.0.1", "port": 10808, "protocol": "socks", "settings": { "udp": true } }],
  "outbounds": [{
    "protocol": "vless",
    "settings": {
      "vnext": [{ "address": "SERVER", "port": 443, "users": [{ "id": "41ba9538-6d4e-4b22-a327-cee6626869d8", "encryption": "none" }] }]
    },
    "streamSettings": {
      "network": "ws",
      "security": "tls",
      "tlsSettings": { "serverName": "SERVER" },
      "wsSettings": { "path": "/ws", "host": "SERVER" }
    }
  }]
}
```

### VLESS + XHTTP + TLS（443，备用）

```json
{
  "log": { "loglevel": "warning" },
  "inbounds": [{ "listen": "127.0.0.1", "port": 10809, "protocol": "socks", "settings": { "udp": true } }],
  "outbounds": [{
    "protocol": "vless",
    "settings": {
      "vnext": [{ "address": "SERVER", "port": 443, "users": [{ "id": "41ba9538-6d4e-4b22-a327-cee6626869d8", "encryption": "none" }] }]
    },
    "streamSettings": {
      "network": "xhttp",
      "security": "tls",
      "tlsSettings": { "serverName": "SERVER" },
      "xhttpSettings": { "path": "/xhttp", "host": "SERVER", "mode": "auto" }
    }
  }]
}
```

测出口：`curl --socks5-hostname 127.0.0.1:10808 https://ipinfo.io/json` / `https://ipapi.co/json`。

## 安全说明

- 这是**一次性测试凭据**，UUID 会随 Orbit 应用 spec 公开上链，请勿复用；测试结束删除应用即可。
- 容器运行在陌生节点运营者机器上，不要在其中放置任何真实账号、密钥或业务数据。
- 仅提供 `freedom` 出站，不做任何本地数据持久化。
