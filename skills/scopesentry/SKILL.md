---
name: scopesentry
description: 通过 MCP 操作 ScopeSentry 安全扫描平台（项目、任务、模板、资产、节点）。当用户提到 ScopeSentry、扫描任务、资产查询、漏洞列表、子域名收集时使用。
tags: scopesentry 扫描 资产 漏洞 子域名
---

# ScopeSentry（经 MCP 使用）

面向**已经部署了 ScopeSentry 实例**的场景。本机不跑它的源码，只通过 MCP 调用。

## 1. 接入

ScopeSentry 的 MCP 端点是 `http://<主机>:8082/mcp`（前面有反向代理时以实际 `/mcp` 为准），鉴权用 `X-API-Key: ssk_...`（也可 `Authorization: Bearer ssk_...`）。API Key 在 Web 界面 **API Key** 页创建，只显示一次。

本项目的 MCP 服务清单在设置项 `mcp_servers_json`（JSON 数组），WebUI 设置页或 `0kay-tui` 的 `/settings` 都能改：

```json
[
  {
    "id": "scopesentry",
    "transport": "http",
    "url": "http://<主机>:8082/mcp",
    "headers": { "X-API-Key": "ssk_你的密钥" }
  }
]
```

改完不用重启进程，Agent 会重新读取这份清单。确认工具列表出现 `list_projects`、`list_assets` 即可。

**所有调用都走 `mcp` 工具**，不存在直接可调的同名工具：

```
mcp action=list                                  # 看有哪些 server 和工具
mcp action=call server=scopesentry tool=list_projects args={}
```

下文每个 `工具名` 都按这个形状调用，参数放进 `args`。

## 2. 工具一览

| 工具 | 用途 |
| --- | --- |
| `list_projects` | 按标签分组的项目树（含项目 ID） |
| `list_projects_data` | 分页项目列表，可按名称搜索 |
| `get_project` | 项目详情 |
| `create_project` | 新建项目 |
| `list_tasks` | 扫描任务列表 |
| `get_task` | 任务详情 |
| `list_scan_templates` | 扫描模板列表 |
| `get_scan_template` | 模板详情 |
| `list_plugin_modules` | 扫描流水线模块名 |
| `list_plugins` | 可用插件（含 hash、默认参数） |
| `create_scan_template` | 创建扫描模板 |
| `create_scan_task` | 创建扫描任务 |
| `list_assets` | 查询各类资产（分页列表） |
| `count_assets` | 统计资产数量 |
| `get_asset_detail` | 资产或漏洞详情 |
| `add_asset_tag` | 为资产添加标签 |
| `list_nodes` | 扫描节点列表 |

参数以各工具自己的 schema 为准（`mcp action=list` 里有）。要「共多少条」用 `count_assets`，不要反复翻页去数。

## 3. 常用工作流

### 3.1 按项目查资产

有项目条件时优先带 `filter.project` 缩小范围，否则跨项目数据太多、响应很慢。

1. `list_projects` 或 `list_projects_data` 取目标项目的 **ObjectID**（`id` / `children[].value`）
2. `list_assets` 传 `filter.project`（**必须是 ID，不能写项目中文名**）

```json
{
  "asset_type": "asset",
  "pageIndex": 1,
  "pageSize": 20,
  "search": "domain=^example.com",
  "filter": { "project": ["<项目ObjectID>"] }
}
```

### 3.2 创建扫描任务

1. `list_nodes` 取在线节点名
2. `list_scan_templates`（或 `create_scan_template`）取模板 **ObjectID**
3. `create_scan_task`：`name`、`node` 必填，`template` 填模板 ID（不能填模板名）

**目标来源 `targetSource`：**

| targetSource | 说明 | 必填参数 |
| --- | --- | --- |
| `general` | 直接输入目标 | `target` |
| `project` | 从项目读目标 | `project`（项目 ObjectID 数组） |
| `asset` | 从资产库搜索 | `search`；可选 `project`、`filter`、`targetNumber` |
| `RootDomain` | 从根域名库搜索 | `search`；可选 `project`、`filter`、`targetNumber` |
| `subdomain` | 从子域名库搜索 | `search`；可选 `project`、`filter`、`targetNumber` |
| `UrlScan` | 从 URL 扫描结果搜索 | `search`；可选 `project`、`filter`、`targetNumber` |
| `*Source`（如 `subdomainSource`） | 从资产页「选中/搜索」创建 | `targetTp=search` 用 `search`；`targetTp=select` 用 `targetIds` |

直接扫根域名：

```json
{
  "name": "example-子域名收集",
  "node": ["node-1"],
  "template": "<模板ObjectID>",
  "targetSource": "general",
  "target": "example.com\nfoo.com",
  "project": ["<项目ObjectID>"]
}
```

从子域名库续扫（按上一任务名筛）：

```json
{
  "name": "example-端口与漏洞",
  "node": ["node-1"],
  "template": "<后续模块模板ObjectID>",
  "targetSource": "subdomain",
  "search": "task==\"example-子域名收集\"",
  "project": ["<项目ObjectID>"]
}
```

### 3.3 根域名完整信息收集：分两阶段

分布式任务以**单个目标**为单位分发。把根域名当一个目标跑全流水线，分到它的那个节点会把扫出来的子域名也留在自己身上继续跑后续模块，负载不均、慢、还容易出错。

1. **第一阶段——只做子域名收集**
   - `targetSource`: `general`，`target`: 所有根域名（多行）
   - 模板只启用 `SubdomainScan`、`SubdomainSecurity`
   - `get_task` 轮询到完成

2. **第二阶段——后续模块**
   - `targetSource`: `subdomain`
   - `search`: `task=="<第一阶段任务名>"`（精确匹配）
   - 模板：端口扫描、资产测绘、漏洞扫描等（可不含 `SubdomainScan`）
   - 子域名作为独立目标分发，并行效率高得多

```
根域名列表 → 阶段1(general + SubdomainScan) → 子域名入库
          → 阶段2(subdomain + task==阶段1任务名) → 端口/资产/漏洞
```

### 3.4 创建扫描模板

1. `list_plugin_modules` → 模块名列表
2. `list_plugins`（可按 `module` 过滤）→ 各插件 `hash` 与默认 `parameter`
3. `create_scan_template`：`modules` 指定「模块 → 插件 hash 数组」

## 4. 资产查询（`list_assets` / `count_assets`）

两者用同一套 `asset_type`、`search`、`filter`；`count_assets` 返回 `{ "total": N }`。

```json
{
  "asset_type": "subdomain",
  "search": "task==\"某任务名\"",
  "filter": { "project": ["<项目ObjectID>"] }
}
```

有项目条件时优先 `filter.project`；对已建索引字段尽量用 `==` 全等或 `^` 前缀，别大面积用 `=` 模糊查询。

### 4.1 asset_type

`asset`、`RootDomain`、`subdomain`、`app`、`mp`、`UrlScan`、`SensitiveResult`、`DirScanResult`、`crawler`、`vulnerability`、`PageMonitoring`、`IPAsset`、`SubdomainTakerResult`

别名：`web`→asset、`vuln`→vulnerability、`ip`→IPAsset、`url`→UrlScan

### 4.2 参数

| 参数 | 说明 |
| --- | --- |
| `pageIndex` / `pageSize` | 分页，默认 1 / 20 |
| `search` | 搜索表达式（见 4.3） |
| `filter` | 精确过滤（见 4.4） |
| `sort` | 仅 UrlScan、DirScanResult 支持按 `length` 排序 |
| `sid` | 仅 SensitiveResult：敏感规则名 |

`search` 与 `filter` 可同时用。

### 4.3 search 表达式

自定义 DSL，**不是 SQL**：

| 运算符 | 含义 | 索引 | 示例 |
| --- | --- | --- | --- |
| `=` | 模糊匹配（转 regex） | **不走索引** | `domain=example` |
| `==` | 精确匹配（全等） | 走索引 | `port==443` |
| `!=` | 排除 | — | `port!="80"` |
| `&&` | 与 | — | `domain==example.com && port==443` |
| `\|\|` | 或 | — | `title=admin \|\| body=login` |

`domain`、`ip`、`port`、`title` 等已建索引，但只有 **`==` 全等** 或 **`^` 前缀**（如 `domain=^example.com`）能走索引；`=` 会被转成 regex，数据量大时很慢。

通用字段：`tag`、`task`（任务名）、`rootDomain`。

**project 不能写进 search**——筛项目一律用 `filter.project`，否则无效或与 `&&` 组合时报错。

| asset_type | 常用 search 字段 |
| --- | --- |
| asset | domain, ip, port, service, app, title, statuscode, icon, banner, type, body, header |
| RootDomain | domain, icp, company |
| subdomain | domain, ip, type, value |
| app / mp | name, icp, company, category, description, url, apk |
| UrlScan | url, input, source, resultId, type |
| SensitiveResult | url, sname, body, info, md5 |
| DirScanResult | url, statuscode, redirect, length |
| vulnerability | url, vulname, matched, request, response, level |
| crawler | url, method, body, resultId |
| PageMonitoring | url, hash, diff, response |
| IPAsset | ip, domain, port, service, webServer, app |
| SubdomainTakerResult | domain, value, type, response |

示例：`domain==www.example.com && port==443`、`domain=^example.com`、`task=="某任务名"`、`level==high`、`statuscode==200`。

确实需要模糊包含再用 `=`（如 `title=admin`），并配合项目条件缩小范围。

### 4.4 filter

同一 key 多个值是 **OR**，不同 key 是 **AND**。

| filter key | 含义 | 取值 |
| --- | --- | --- |
| `project` | 所属项目 | **ObjectID**（`list_projects` 取） |
| `task` | 来源任务 | **任务名称**（`list_tasks` 的 `name`） |
| `port` | 端口 | 如 `"443"` |
| `service` | 服务/协议 | 如 `"https"` |
| `app` | 应用指纹 | 如 `"Nginx"` |
| `icon` | 图标 hash | |
| `statuscode` | HTTP 状态码 | 主要用于 asset |
| `status` | 状态 | UrlScan/DirScan 的 HTTP 码；漏洞/敏感信息处理状态 |
| `level` | 漏洞等级 | critical / high / medium / low / info |
| `type` | 类型 | 如子域名记录类型 A、CNAME |
| `color` / `sname` | 敏感规则颜色 / 名称 | SensitiveResult |
| `tags` | 标签 | |

| asset_type | 可用 filter key |
| --- | --- |
| asset | project, port, service, app, icon, statuscode, type, task, tags |
| RootDomain | project, tags |
| subdomain | project, type, task, tags |
| app / mp | project, tags |
| UrlScan | status, tags |
| DirScanResult | status, tags |
| SensitiveResult | status, color, sname, tags |
| crawler | project, task, tags |
| vulnerability | project, level, status, task, tags |
| PageMonitoring / SubdomainTakerResult | tags |
| IPAsset | project, port, service, app |

组合示例：

```json
{
  "asset_type": "asset",
  "search": "domain=^baidu && port==443",
  "filter": { "project": ["<项目ObjectID>"], "port": ["443"] },
  "pageIndex": 1,
  "pageSize": 10
}
```

注意：

- `filter.project` 填 ObjectID，不要填项目显示名
- 已知值用 `==`，前缀用 `^`，别对大表滥用 `=` 模糊匹配
- UrlScan 的 HTTP 状态用 `filter.status`；DirScanResult 可在 search 用 `statuscode==200`
- SensitiveResult 按规则名：`search` 用 `sname=规则名`，或 `filter.sname`

### 4.5 sort

仅 **UrlScan**、**DirScanResult** 支持：`{"length": "ascending"}`。其他类型忽略，按时间排序。

## 5. 扫描模板模块名

`TargetHandler`、`SubdomainScan`、`SubdomainSecurity`、`PortScanPreparation`、`PortScan`、`PortFingerprint`、`AssetMapping`、`AssetHandle`、`URLScan`、`WebCrawler`、`URLSecurity`、`DirScan`、`VulnerabilityScan`、`PassiveScan`

## 6. 故障排查

| 现象 | 处理 |
| --- | --- |
| MCP 看不到工具 | 查 `mcp_servers_json` 里的 url、API Key，确认实例在跑；`mcp action=list` 看 server 有没有注册上 |
| 401 / 403 | 重新创建或更换 API Key |
| 资产查不到 | 确认 `filter.project` 是 ObjectID；别把 project 写进 search |
| 模板/任务创建失败 | `template` 必须是模板 ObjectID；`node` 填在线节点名 |
| 查询很慢或卡住 | 有项目时加 `filter.project`；已索引字段改用 `==` 或 `^`；缩小 `pageSize` |

## 7. 边界

这套工具能读资产、建任务、建模板、打标签，**不能**删任务、删项目、改扫描结果。要删要改让用户在 Web 界面做。建任务前先确认目标范围是用户明确给的——扫描是对外发流量，范围错一个域名就是打到别人的资产上。
