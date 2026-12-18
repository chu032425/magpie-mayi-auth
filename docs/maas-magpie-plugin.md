# 蚂蚁数科 MaaS 的 Magpie 订阅插件：调研与设计文档

| 项目 | 内容 |
| --- | --- |
| 状态 | 已实现 v0.1.2（`magpie-mayi-auth`） |
| 日期 | 2026-12-18 |
| 目标 | Magpie 订阅插件（兼容 OpenCode v1 插件接口） |
| 运行时 | Magpie 的 Bun 插件宿主；测试兼容 Node.js 20+，不依赖 Java/JDK |
| 插件名 | `magpie-mayi-auth` |
| 供应商 ID | `antdigital-maas` |

## 1. 摘要

目标是在 Magpie 中接入蚂蚁数科大模型服务平台（DTMaaS / MaaS），让用户一次登录后可以：

1. 使用 MaaS API Key 调用模型；
2. 动态获取当前 API Key 可访问的模型列表；
3. 使用 AK/SK 和 API Key ID（`tokenId`）查询并展示模型调用次数、Token 用量；
4. 在额度卡片上看到清晰、可信的数据说明，并可以跳转到控制台查看官方额度。

### 1.1 能力与限制结论

| 需求 | 公开接口现状 | 插件方案 |
| --- | --- | --- |
| 模型调用 | 支持 OpenAI 兼容 Chat Completions | `@ai-sdk/openai-compatible` + API Key |
| 模型列表 | 支持 OpenAI / Anthropic 两种兼容接口，仅接受 API Key | 动态拉取并转换为 Magpie 模型 |
| 模型用量 | AK/SK 调 OpenAPI `antdigital.dtmaas.apikey.usage.query` | JS 直接签名调用，不需要 Java SDK |
| 计费与额度单位 | Token Plan for Agent 使用 Credit（官方文档亦称 Credits）；Token Plan 使用调用次数；按量付费使用 CNY/余额 | 当前按 Token Plan for Agent（Credit）标注套餐，不能把 Token 直接标成 Credit |
| API Key 明文/创建/重置 | 未发现公开 API；控制台人工获取 | 登录时手动填写 |
| `tokenId` | 用量接口必需；未发现由 API Key 自动解析的公开 API | 登录时手动填写 `token-xxx` |
| 账号总额度、剩余额度 | 未发现公开 API | 不展示数值；标注 Credit 并引导到控制台查看 |
| 消费金额、Credits 扣减 | 用量接口明确不返回 Credit/费用 | 当前版本不计算或伪造 Credit/费用，仅展示真实 Token 并提供控制台入口 |
| Java/JDK | 官方示例和 SDK 基于 Java | 全部用 JS 实现，开发、运行、测试均不需要 JDK |

### 1.2 关键结论

- **可以不用 Java/JDK。** 用量查询本质上是一个带 HMAC-SHA1 签名的 HTTPS 表单请求，可用运行时内置的 `fetch` 和 `node:crypto` 完成；模型列表和模型请求都是普通 Bearer Token 请求。
- **官方 Java SDK 没有额外业务能力。** `openapi-antdigital-dtmaas:1.0.0` 只暴露 `queryApikeyUsage` / `queryApikeyUsageEx`，对应唯一 action `antdigital.dtmaas.apikey.usage.query`，不包含模型列表、API Key 管理、余额或账单接口。
- **API Key 必须手动填写。** 控制台前端存在若干私有接口，但依赖浏览器 IAM 登录态，部分接口还要求未公开的签名请求头，不能作为插件的稳定依赖。
- **`tokenId` 实际上也是第四个必填项。** 创建、调用模型用 API Key；查询用量用 AK/SK 认证，并通过 `tokenId` 指定要查哪个 API Key。三者不能互相替代。
- **账户总额度无法通过公开 API 获得。** 用量接口只统计某个 API Key 在一段时间内的模型调用次数和 Token，不返回账户余额、套餐总额度或 Credit。用户实际使用 Token Plan for Agent（预付费，单位 Credit）；插件会在卡片标注该套餐与 Credit 单位并提供控制台入口，但数值只展示真实 Token 与调用次数，不估算或伪造 Credit。

## 2. 调研结果

### 2.1 MaaS 接口清单

参考资料：

- [快速接入](https://maas.antdigital.com/docs/quick-access)
- [获取模型列表](https://maas.antdigital.com/docs/get-model-list)
- [查询模型用量](https://maas.antdigital.com/docs/platform-api/query-api-usage)
- [获取 AK/SK 指南](https://maas.antdigital.com/docs/platform-api/get-ak-sk)
- [获取 API Key](https://maas.antdigital.com/docs/console/api-key)
- [编写 Magpie 插件](https://usemagpie.ai/docs/zh/plugins)

#### 模型调用

| 项目 | 值 |
| --- | --- |
| 推理基地址 | `https://maas-api.antdigital.com/v1` |
| 接口示例 | `POST https://maas-api.antdigital.com/v1/chat/completions` |
| 鉴权 | `Authorization: Bearer <MAAS_API_KEY>` |
| 格式 | OpenAI Chat Completions 兼容 |

#### 模型列表

平台提供两套模型列表接口，均使用 MaaS API Key，不接受 AK/SK：

| 格式 | 接口 | 分页 | 主要字段 |
| --- | --- | --- | --- |
| OpenAI 兼容 | `GET https://maas-api.antdigital.com/compatible-mode/v1/models` | 不支持，一次返回完整列表 | `id`、`created`、`owned_by`、可选 `priceInfo` |
| Anthropic 兼容 | `GET https://maas-api.antdigital.com/v1/models` | 支持 `after_id` 游标分页 | `id`、`display_name`、`created_at`、`max_input_tokens`、`max_tokens`、`capabilities`、可选 `priceInfo` |

两者都支持 `withPrice=true` 返回阶梯定价。`priceInfo` 当前给出的是人民币（CNY）每百万 Token 的字符串价格，并可能按上下文分档；它不等于 Credits 扣减或最终账单。

#### 模型用量

| 项目 | 值 |
| --- | --- |
| Endpoint | `POST https://openapi.antdigital.com/gateway.do` |
| Action / `method` | `antdigital.dtmaas.apikey.usage.query` |
| 版本 | `version=1.0` |
| 鉴权 | AK/SK，`sign_type=HmacSHA1` |
| 查询对象 | `token_id=<token-xxx>`，不是 API Key 明文 |
| 支持 Key 类型 | 按量付费 API Key、Token Plan for Agent API Key |

请求参数：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `product_instance_id` | 是 | 固定为 `dtmaas-prod` |
| `token_id` | 是 | API Key ID，格式为 `token-xxx` |
| `start_time` | 是 | 必须带时区，包含该时刻 |
| `end_time` | 是 | 必须带时区，不包含该时刻 |
| `page_num` | 否 | 从 1 开始，默认 1 |
| `page_size` | 否 | 每页模型记录数，默认 10，文档示例使用 20 |
| `sort_by` | 否 | `callCount`、`totalTokens`、`inputTokens`、`outputTokens`、`cacheTokens` |
| `sort_order` | 否 | `asc` / `desc`，默认 `desc` |

时间与分页约束：

- 时间必须带时区；开始时间必须早于结束时间。
- 单次查询跨度不能超过 90 天，开始时间应在最近 3 个月内。
- 按完整 5 分钟区间对齐；未对齐时，开始时间向后对齐、结束时间向前对齐，对齐后至少保留一个完整区间。
- 结束时间不能超过已经结束的 5 分钟边界；包含开始时间、不包含结束时间。
- 数据存在汇总延迟，刚结束的调用未必立刻可见。
- `total` 是满足条件的**模型记录数**，不是调用次数；应逐页读取到累计数量达到 `total` 或返回空列表。
- 非 Token 计量模型的 Token 字段可能为空。为空表示不适用，不能当作数值 `0` 展示。

响应核心字段：

| 字段 | 说明 |
| --- | --- |
| `result_code` / `result_msg` | 必须显式判断；成功为 `OK` / `Success` |
| `req_msg_id` | 请求追踪 ID，可用于排查 |
| `total` | 模型记录总数 |
| `usages[].modelId` | 模型 ID |
| `usages[].callCount` | 调用次数 |
| `usages[].totalTokens` | 总 Token |
| `usages[].inputTokens` | 输入 Token，不含单独统计的缓存 Token |
| `usages[].outputTokens` | 输出 Token |
| `usages[].cacheTokens` | 缓存创建与缓存命中 Token |

该接口**不返回**消费金额、费用、Credits 扣减、套餐总额度或账户余额。

单位说明：

- Token Plan for Agent 以 **Credits** 作为统一额度和消耗单位；
- Token Plan（Coding Plan）以模型调用次数（Prompt 次数）作为额度单位，并按 5 小时、每周、每月重置；
- 按量付费以 CNY 和账户余额结算；
- 无论何种计费方式，`antdigital.dtmaas.apikey.usage.query` 返回的 Token 数与调用次数都不是 Credits 扣减；模型列表的 `priceInfo` 是 CNY 阶梯价，也不是 Credit 单价。

因此，当账号属于 Token Plan for Agent 时，官方单位应使用 `Credit`；用户当前使用的正是该预付费套餐。由于公开接口只能提供 Token 与调用次数，插件在卡片上明确标注套餐与 Credit 单位并给出控制台入口，但不把 Token 数改标签当作 Credit，也不展示或估算真实额度。

#### 权限说明中的差异

两份公开文档对权限的描述略有不同：

- 《查询模型用量》写明“创建服务账号并获取 AK/SK 后即可调用，无需额外授权”；
- 《获取 AK/SK 指南》明确要求为服务账号授予 DTMaaS OpenAPI 权限，否则可能因权限不足失败。

插件实现应按更严格的情况处理：遇到权限相关错误时，提示用户检查服务账号是否已获得 DTMaaS OpenAPI 只读查询权限、租户/空间是否正确。

### 2.2 Java SDK 能力审计

检查的制品：

```text
com.antgroup.antchain.openapi:openapi-antdigital-dtmaas:1.0.0
```

结论：

- `Client` 只有 `queryApikeyUsage(request)` 与 `queryApikeyUsageEx(request, headers, runtime)` 两个业务入口。
- 两者最终都调用 `doRequest("1.0", "antdigital.dtmaas.apikey.usage.query", "HTTPS", "POST", "/gateway.do", ...)`。
- 模型定义只有 `Config`、`QueryApikeyUsageRequest`、`QueryApikeyUsageResponse`、`ApiKeyModelUsageItem`。
- 依赖的 Tea / AntChain 工具库只提供 HTTP 请求、参数序列化、签名和响应解析，不提供 API Key、余额、账单等额外业务接口。
- SDK 可以用其他语言按协议等价重写，不存在必须依赖 JVM 的独有协议或加密算法。

阅读 `1.0.0` 源码时还发现一个需要规避的行为：`antchain-util:0.1.9` 的 `AntchainUtils.hasError` 在 `result_code` 不等于 `ok` 时返回 `false`，导致客户端 `doRequest` 不会在这种响应上抛出 `TeaException`。因此自研客户端**必须直接检查响应体中的 `result_code`**，不能只依赖 HTTP 状态码或 SDK 示例的错误处理假设。

### 2.3 API Key 与账户额度调研

截至 2026-12-18：

1. 公开文档只描述如何在控制台查看、创建、重置、禁用和删除 API Key，没有提供公开的 API Key 管理 OpenAPI。
2. 未发现可以用 AK/SK 换取 API Key 明文、查询 API Key 明文或由明文 API Key 反查 `tokenId` 的公开接口。
3. 未发现查询账号总额度、剩余额度、套餐 Credits 或账单余额的公开 API。
4. 控制台前端 bundle 中存在 `/api/v1/coding-plan/*`、`/api/v1/user-tokens/*`、`/api/v1/usage/*`、`/api/v1/tenants/*/balance` 等浏览器接口，但它们依赖 IAM 登录态 Cookie，部分写操作还要求额外的 `X-Signed-Request-*` 请求头，没有公开签名规范和稳定性承诺。

因此不以控制台私有接口作为插件能力来源。插件只调用公开文档中的 `maas-api.antdigital.com` 与 `openapi.antdigital.com`。

### 2.4 为什么不需要 Java/JDK

用量查询可以拆成两个标准动作：

1. 用运行时内置 HMAC-SHA1 计算请求签名；
2. 用标准 `fetch` 发送 HTTPS 表单请求并解析 JSON。

推荐实现：

- 运行环境：Magpie 自带的 Bun；本地测试兼容 Node.js 20+；
- HTTP：全局 `fetch`；
- 签名：`node:crypto` 的 `createHmac("sha1", sk)` 与 `randomUUID()`；
- 无第三方 OpenAPI SDK、无 Java 子进程、无 JAR 文件、无 JDK 安装步骤。

`@ai-sdk/openai-compatible` 仅作为 Magpie/OpenCode 的模型协议适配器写在 provider 配置中，不是本仓库需要单独实现或维护的 HTTP SDK。

## 3. 产品设计

### 3.1 范围

首版包含：

- API Key + AK/SK + `tokenId` 登录；
- 动态模型列表；
- 通过 OpenAI 兼容接口转发模型请求；
- 查询并展示最近 N 天的模型调用次数与 Token 用量；
- 展示 Token Plan for Agent（Credit）套餐标签与只读计费说明；
- 用量卡片上的只读操作按钮（打开控制台）；
- 凭据脱敏、超时、重试、错误提示、单元测试。

首版不包含：

- 创建、查询、重置或删除 API Key；
- 修改账户额度、购买套餐或充值；
- 账单金额、Credits 扣减的精确计算；
- 把 Token 推算成 Credits 或人民币；
- 依赖控制台私有接口或浏览器 Cookie；
- 自动签到、刷新令牌或模型推理之外的写操作。

### 3.2 供应商身份

| 项目 | 值 |
| --- | --- |
| npm 包名 | `magpie-mayi-auth` |
| 导出函数 | `AntdigitalMaasPlugin` |
| provider ID | `antdigital-maas` |
| 展示名称 | `蚂蚁数科 MaaS` |
| 插件图标 | `assets/icon.png`（64×64 PNG，以 data URI 写入 `package.json` 的 `magpie.icon`） |
| 推理 base URL | `https://maas-api.antdigital.com/v1` |
| 协议适配器 | `@ai-sdk/openai-compatible` |
| GitHub 仓库 | <https://github.com/chu032425/magpie-mayi-auth> |

### 3.3 登录信息

采用一个 Magpie `api` 登录方式，通过 `prompts` 依次收集字段，再由 `authorize(inputs, { signal })` 校验并返回 `{ type: "success", key, metadata, accountId }`。

| 字段 | prompt key | 输入类型 | 必填 | 保存位置 | 用途 |
| --- | --- | --- | --- | --- | --- |
| MaaS API Key | `apiKey` | password | 是 | Magpie 账号 `key` | 模型列表与模型推理 |
| AccessKey ID | `accessKeyId` | password | 是 | `metadata.accessKeyId` | OpenAPI 调用身份 |
| AccessKey Secret | `accessKeySecret` | password | 是 | `metadata.accessKeySecret` | 本地签名 |
| API Key ID | `tokenId` | text | 是 | `metadata.tokenId`、`accountId` | 指定要查询用量的 API Key |

保存规则：

- API Key 只保存在 Magpie 的账号 `key` 中，不重复写入 `metadata`。
- AK/SK 与 `tokenId` 放在 `metadata`，不得出现在 `accountId`、日志或错误文本中。
- `accountId` 使用 `tokenId`，避免把任何密钥当账号标识；同一供应商可登录多个账号。
- 所有输入先去掉首尾空白；拒绝空值。
- `tokenId` 必须匹配 `^token-\S+$`。如果用户误把明文 API Key 填进来，应直接提示它应为控制台显示的 `token-xxx` ID。

`authorize` 校验策略：

1. 使用 API Key 请求 OpenAI 兼容模型列表，确认 API Key 有效（HTTP 2xx、响应可解析且 `data` 为数组）；
2. 使用 AK/SK 和 `tokenId` 对最近一个完整的 5 分钟区间发起只读用量查询；
3. 两步都返回成功才保存账号；
4. 模型列表为空但请求成功时允许登录，避免把“当前 Key 暂无可见模型”误判为凭证错误；
5. API Key 返回 401/403 时提示“API Key 无效或已禁用”；
6. `tokenId` 不存在、AK/SK 验签失败、OpenAPI 权限不足时，返回可操作的失败原因；
7. 429、5xx 或网络超时提示稍后重试，不把临时故障误报为凭证错误。

当前版本按需求将四项都设为必填；后续如希望支持“仅用于推理、暂不展示用量”的账号，可再考虑把 AK/SK 与 `tokenId` 改为可选。

### 3.4 额度与用量卡片

当前公开接口下，卡片只展示能够证明的数据（所有窗口均设置 `aside: true`）：

- 套餐标签：卡片标题显示 `Token Plan for Agent · Credit`；
- 统计窗口：默认最近 7 天，可配置为 1 到 90 天；
- 汇总：调用次数、总 Token、输入 Token、输出 Token、缓存 Token；
- Credit 说明窗口：`Credit 额度`，显示 `Token Plan for Agent（预付费）· 计费单位 Credit · 公开接口不返回总额度、Credit 余额或扣减，请在控制台查看`；
- 按模型分组：每个模型的调用次数与上述 Token 指标；
- 时间说明：明确“截至”时间和“数据可能有汇总延迟”；
- 非 Token 模型：只显示调用次数，并标注“Token 不适用”，不显示为 0；
- 官方额度：无法获取，不显示 `balance`、`used`、`amount` 或 `limit`。
- 异常与截断：分页未完成时标注“未完整加载”；查询失败时返回脱敏错误并保持 `signIn: "kept"`，不影响模型调用。

单位策略（已确认）：

- 当前用户使用 Token Plan for Agent（预付费），官方计费单位是 **Credit**；
- 卡片通过 `plan` 字段与说明窗口明确显示套餐与 Credit 单位，但数值仍以 **Token** 和调用次数为展示单位；
- 公开接口不返回 Credit 总额度、余额或扣减，因此不估算、不展示“预计 Credit”，也不把 Token 改名成 Credit；
- Magpie 支持 `unit: "Credit"`、`amount` / `limit` 或 `balance`，但只有未来接入官方 Credit 数据源后才启用；
- 即使未来增加 Credit 展示，也不会用 Token 数直接改名或按不可靠倍率冒充官方额度。

当前公开接口下的 Magpie 返回值示意（实际窗口名与文案以 `src/usage.mjs` 为准）：

```json
{
  "plan": "Token Plan for Agent · Credit",
  "windows": [
    {
      "name": "模型用量（近 7 天）",
      "display": "调用 789 次 · 1,234,567 tokens（输入 800,000 / 输出 300,000 / 缓存 134,567） · 截至 12-18 10:00（北京时间，不含结束时刻；可能有汇总延迟）",
      "aside": true
    },
    {
      "name": "Credit 额度",
      "display": "Token Plan for Agent（预付费）· 计费单位 Credit · 公开接口不返回总额度、Credit 余额或扣减，请在控制台查看",
      "aside": true
    },
    {
      "name": "qwen3.8",
      "display": "调用 500 次 · 900,000 tokens（输入 600,000 / 输出 220,000 / 缓存 80,000）",
      "aside": true
    }
  ]
}
```

映射原则：

- 所有窗口都设置 `aside: true`，确保它们只是展示，不参与 Magpie 的账号健康度、限额或路由排序。
- 不传 `used`、`amount`、`limit`、`balance`，除非未来接入有官方依据的额度接口。
- `plan` 固定为 `Token Plan for Agent · Credit`（属于当前版本的套餐展示说明，不代表接口探测结果）；不传 `until`、`renew`、`resets`，因为用量接口无法判断套餐周期或重置次数。
- 默认展示全部模型；若模型数量过多，可通过选项 `maxModelWindows`（默认 10）限制顶部模型数量，并把剩余项合并为“其他模型”，避免卡片过长。
- 查询失败时返回 `{ "plan": "Token Plan for Agent · Credit", "error": "脱敏后的可操作错误", "windows": [], "signIn": "kept" }`，不阻断模型调用。

卡片操作：

- 仅当 `magpie?.cardActions === true` 且 `includeConsoleActions !== false` 时，`auth.usage` 返回“打开用量页”“打开 Token Plan 页”“打开 API Key 页”三个只读按钮。
- `auth.action` 只返回固定控制台链接：`https://maas.antdigital.com/console/usage`、`https://maas.antdigital.com/console/token-plan-agent` 与 `https://maas.antdigital.com/console/apiKey`，不执行写操作。
- 未提供 `magpie.cardActions` 或版本不支持时，不返回 `actions`，保持兼容。

## 4. 技术设计

### 4.1 Magpie 钩子映射

| 钩子 | 使用方式 |
| --- | --- |
| `config` | 使用 `??=` 注册 provider 和基础配置，避免覆盖用户配置 |
| `auth.methods` + `authorize` | 收集四项凭证，校验 API Key + 一次只读用量查询 |
| `auth.loader` | 按账号返回 `{ baseURL, apiKey }`，模型请求只使用 MaaS API Key |
| `provider.models` | 按账号用 API Key 拉取模型；可选补全元数据 |
| `auth.usage` | 只在账号作用域内用 AK/SK 与 `tokenId` 拉取用量，返回 Token Plan 套餐标签、只读窗口与可选控制台操作 |
| `auth.action` | 仅在 `magpie.cardActions` 为 true 时返回控制台链接 |
| `auth.refresh` / `auth.checkin` | 不实现；API Key、AK/SK 没有 OAuth 刷新或签到能力 |
| middleware / agent / gateway | 不涉及，本插件只做供应商接入与额度展示 |

### 4.2 数据流

```mermaid
flowchart LR
  U[用户] -->|API Key / AK / SK / tokenId| M[Magpie]
  M -->|auth.loader: API Key| I[MaaS 推理<br/>maas-api.antdigital.com]
  M -->|provider.models: API Key| L[MaaS 模型列表]
  M -->|auth.usage: AK/SK + tokenId| O[OpenAPI 用量查询<br/>openapi.antdigital.com]
  O -->|按模型汇总| C[用量聚合与格式化]
  C -->|只读 windows / aside| M
  L -->|模型元数据| M
```

关键隔离：

- 模型推理与模型列表请求只能看到 API Key；
- OpenAPI 用量查询只读取 `metadata` 中的 AK/SK 与 `tokenId`；
- AK/SK 永远不出现在发往 MaaS 推理接口的请求头或请求体中。

### 4.3 插件配置与 loader

入口保持精简，具体钩子装配位于 `src/plugin.mjs` 与 `src/auth.mjs`：

```js
import { createPlugin } from "./src/plugin.mjs";

export const AntdigitalMaasPlugin = async (input = {}, options = {}) =>
  createPlugin(input, options);
```

`config` 使用 `??=` 注册 provider 与一个保守的种子模型（`qwen3.6-plus`），不覆盖用户已有配置；`auth.methods` 提供四项 prompt，`authorize` 校验 API Key 与用量接口，`loader` 只向推理接口暴露 API Key，`usage` 使用 AK/SK + `tokenId` 查询并返回只读窗口。

`loader` 由 Magpie / AI SDK 自动向 OpenAI 兼容接口发送 `Authorization: Bearer <API Key>`；不需要为了传 Key 额外包装 `fetch`。如果未来要增加非敏感请求头，再在 loader 中扩展。

### 4.4 模型列表与映射

#### 获取顺序

1. **主列表**：`GET https://maas-api.antdigital.com/compatible-mode/v1/models?withPrice=true`，只带 `Authorization: Bearer <API Key>`。
2. **元数据补全（可选）**：`GET https://maas-api.antdigital.com/v1/models?withPrice=true`，按 `after_id = last_id` 分页直到 `has_more === false`，最多 20 页并在主请求截止时间前最多额外预留 3 秒。
3. 只保留主列表中存在的模型 ID。补全接口若失败、超时或返回空，不影响主列表和登录（登录校验只请求主列表，不做补全）。
4. 模型结果由 Magpie 按账号作用域调用 `provider.models` 获取，不跨账号共享。

#### 字段映射

| MaaS 字段 | Magpie / OpenCode 模型字段 | 规则 |
| --- | --- | --- |
| `id` | `id`、`api.id` | 必填；以 OpenAI 兼容列表为准 |
| `display_name` | `name` | 缺失时使用 `id` |
| `max_input_tokens` | `limit.context` | 有值才采用 |
| `max_tokens` | `limit.output` | 有值才采用 |
| `created_at` / `created` | `release_date` | 转换为可解析的日期；缺失时省略 |
| `capabilities` | `capabilities` | 当前接口固定为 `null`，不代表不支持；不能据此臆断 |
| `priceInfo` | 不直接映射为 `cost` | 原始价格以 CNY/百万 Token 分档返回 |

#### 模型类型分类

MaaS 主列表只有模型 ID，Anthropic 兼容列表当前也不返回可用的模态信息，因此插件需要在映射层补足 Magpie 所需的 `capabilities.input` / `capabilities.output`。分类按以下优先级进行：

1. 接口返回的显式能力字段：`capabilities.input/output`、`modalities.input/output`、`input_modalities/output_modalities`，以及 `type`、`model_type`、`task`、`category`、`tags` 等提示字段。
2. 模型 ID 与显示名的保守规则：
   - 重排：`rerank` / `reranker`
   - 嵌入：`embedding` / `embed` / `bge-` / `voyage-` / `gte-`
   - 语音识别：`asr` / `paraformer` / `sensevoice` / `whisper` / `transcribe`
   - 语音合成：`tts` / `cosyvoice` / `sambert` / `text-to-speech`
   - 视频：`t2v` / `i2v` / `r2v` / `video` / `sora` / `seedance` / `kling` / `happyhorse` / `happywan` / `viggle` / `magi-2`
   - 图像：`t2i` / `image` / `imagen` / `flux` / `seedream` / `z-image` 等
3. 无法判断时保持普通对话模型，不虚构能力。

能力映射结果：

| 类型 | `capabilities.input` | `capabilities.output` | Magpie 中的位置 |
| --- | --- | --- | --- |
| 对话 | `text: true`（VL/OCR 模型另加 `image: true`） | `text: true` | 供应商模型列表 |
| 图像生成 | `text: true` | `image: true`、`text: false` | 图像模型 |
| 视频生成 | `text: true` | `video: true`、`text: false` | 视频模型 |
| 语音合成 | `text: true` | `audio: true`、`text: false` | 文字转语音 |
| 语音识别 | `audio: true` | 全部 `false`（非对话模型标记） | 语音转文字 |
| 嵌入 | `text: true` | `text: true`（保持模型可见） | 供应商模型列表（见下方说明） |
| 重排 | `text: true` | `text: true`（保持模型可见） | 供应商模型列表（见下方说明） |

关于语音识别的 ID：Magpie 的 `catalog.ServesOf` 只按模型 ID 中的 `transcribe` / `whisper` 识别语音识别模型。`fun-asr-realtime`、`paraformer-realtime-v2` 等 ID 不含这些词，因此插件会在列表 ID 末尾追加 `-transcribe`，并把真实的 MaaS 模型 ID 写入 `api.id`。Magpie 请求上游时使用 `api.id`，所以不会把后缀发送给 MaaS；显示名称仍使用接口返回的 `display_name`。

Magpie 目前会把“只输出图像/视频”的模型同时保留在对话模型列表中（其上游设计如此），插件只能保证它们同时出现在对应的图像/视频分类中，不能从对话列表强制移除。

嵌入和重排模型有一个上游限制：Magpie 的供应商编辑器和网关只从“实时拉取的供应商列表 / 内置 preset”读取嵌入与重排模型，不会读取插件模型列表中的这两类模型。如果把这两类模型的输出标成“非对话”，它们会从 Magpie 中完全消失（既不显示在对话列表，也不会出现在嵌入/重排行）。因此插件保留它们的 `output.text`，让它们仍可见并可通过 ID 在 `/v1/embeddings`、`/v1/rerank` 路由，但无法把它们从“其他”移到独立的嵌入/重排行。

关于定价：

- Magpie 的模型 `cost` 是按**百万 Token 的美元价格**解释的，不能把 `priceValue=4.00`（CNY）直接写入 `cost`。
- 阶梯定价包含上下文档位，不能简单取第一条作为模型默认价格。
- 首版不写入 `cost`，也不展示推算金额；后续如需估算，必须保留币种、档位、汇率来源和“估算”标识。

关于“免费模型”：

- 模型列表接口没有文档化的 `free` / `is_free` 字段，无法直接判断哪些模型免费。
- `withPrice=true` 时，只有“有阶梯定价”的模型返回 `priceInfo`；没有 `priceInfo` 只表示未返回阶梯定价，不能据此推断为免费。
- 即使 `priceInfo` 中所有适用单价都是 `"0.00"`，也只能证明标价为零；在平台明确将其定义为免费之前，不设置 Magpie 模型的 `free: true`。
- 新用户赠送调用次数、Token Plan 套餐内可用等属于账户或套餐权益，不是模型列表中的模型属性，也不能由该接口判断。
- 后续如确认 MaaS 的免费判定规则，可在模型映射层集中补充，并保留原始 `priceInfo` 作为依据。

#### 模型默认值与能力

- 若 `/v1/models` 未返回 `max_input_tokens` / `max_tokens`，使用保守模板值（上下文 `128,000`、输出 `8,192`），不把未知上限宣称成模型官方能力。
- 当前 `capabilities` 固定返回 `null`，因此不在首版自动推断 `reasoning` 等能力；模型模板提供可用的保守默认值。
- 不硬编码某一时期的完整模型清单；动态列表失败时返回基础 provider 列表并展示失败原因。

#### 失败处理

- 401/403：抛出带 `signIn: "expired"` 的错误，让 Magpie 标记账号需要重新登录，并提示 API Key 无效或已禁用。
- 429/5xx/网络错误：默认重试 1 次，仍失败则抛出不含 `signIn` 的错误；Magpie 保留基础模型列表，不把账号误标为失效。
- 元数据补全失败：静默降级；诊断信息只记录状态码、错误码和 `requestId`，不记录 API Key。

### 4.5 用量查询与时间窗口

#### 默认窗口算法

- 时区：默认固定为北京时间（`+08:00`），展示时也明确标注“北京时间”；后续可配置时区。
- 区间长度：默认 7 天，可通过插件选项 `usageWindowDays` 配置，最大 90 天。
- 5 分钟对齐：设 `floor5(t)` 为向下的 5 分钟边界。
  - `end = floor5(now - 5 分钟)`，保守退一个区间，规避本机时钟偏差。
  - `start = end - N 天`；因为 24 小时是 5 分钟的整数倍，`start` 自动落在边界上。
  - 服务端要求开始时间在最近 3 个月内；若计算出的 `start` 早于当前北京时间往前 3 个自然月，则自动向上对齐到该下限并标记 `clamped`，有效天数按实际跨度向上取整，卡片显示“受最近 3 个月限制已自动缩短”，不静默少查数据。
- 请求使用完整 ISO 8601 时间并带时区，例如 `2026-12-11T00:00:00+08:00`。
- 展示文案注明：包含开始时间、不包含结束时间，且可能存在汇总延迟。

#### 分页

- `page_num` 从 1 开始，`page_size=20`（公开文档明确出现过的保守值）。
- `sort_by=callCount`、`sort_order=desc`，分页期间保持全部条件不变。
- 持续翻页，直到：
  - 已收集记录数达到 `total`；或
  - 当前页为空；或
  - 达到安全上限（例如 100 页）或总超时。
- 按 `modelId` 去重；跨页出现重复时保留最新一条，不重复累加。
- 若未能在超时内取完，展示已取得的数据并明确标注“未完整加载”，不要把部分数据伪装成完整总量。

#### 聚合与格式化

- 直接累加接口返回的 `callCount`、`totalTokens`、`inputTokens`、`outputTokens`、`cacheTokens`；不要自行用 `input + output + cache` 重算 `totalTokens`，以免与平台口径不同。
- 同时兼容 snake_case 与 camelCase 字段命名：`model_id` / `modelId`、`call_count` / `callCount`、`total_tokens` / `totalTokens`、`input_tokens` / `inputTokens`、`output_tokens` / `outputTokens`、`cache_tokens` / `cacheTokens`。
- 数值字段只有 `null` / `undefined` 时视为“不适用/未知”；数值 `0` 是有效值。
- 一个模型若 Token 字段为空，展示“调用 N 次 · Token 不适用”。
- 汇总时若包含非 Token 模型，展示“另有 N 个非 Token 计量模型”，不把缺失值当 0 后给出误导性的 Token 总量。
- 多个模型的汇总可能仍是未知：只有全部模型都有有效数值时才显示完整 Token 汇总；否则显式标注已知部分和缺失项。
- 排序：优先 `totalTokens` 降序，其次 `callCount` 降序，最后按 `modelId` 稳定性排序。

#### 缓存与刷新

- 内存缓存：成功结果 60 秒、部分结果 30 秒、失败结果 15 秒；最多保留 32 个条目，按账号哈希和查询参数分区，避免 Magpie 频繁刷新用量时触发限流。
- 并发刷新同一账号时复用同一个进行中的 Promise。
- 缓存键不包含明文 AK、SK 或 API Key；凭据变化后自动失效。
- 缓存仅存在于进程内，不落盘。

### 4.6 OpenAPI 请求与签名

#### 请求形态

```text
POST https://openapi.antdigital.com/gateway.do?<query>&sign=<base64-signature>
Content-Type: application/x-www-form-urlencoded; charset=utf-8
Accept: application/json
```

Query 参数：

| 参数 | 值 |
| --- | --- |
| `method` | `antdigital.dtmaas.apikey.usage.query` |
| `version` | `1.0` |
| `sign_type` | `HmacSHA1` |
| `req_time` | UTC，格式 `yyyy-MM-dd'T'HH:mm:ss'Z'` |
| `req_msg_id` | 32 位无连字符 UUID |
| `access_key` | AK |
| `base_sdk_version` | `TeaSDK-2.0` |
| `sdk_version` | `1.0.0` |
| `_prod_code` | `DTMAAS` |
| `_prod_channel` | `default` |

表单 Body 参数：

- `product_instance_id=dtmaas-prod`
- `token_id`
- `start_time`
- `end_time`
- `page_num`
- `page_size`
- `sort_by`
- `sort_order`

#### 签名步骤

1. 合并实际要发送的 Query 参数和表单 Body 参数，排除尚未生成的 `sign`；不要把 `undefined` / `null` 序列化成字符串。
2. 按参数名字典序排序。
3. 对每个 key 和 value 做 UTF-8 的 RFC 3986 编码：
   - 不编码 `A-Z a-z 0-9 - _ . ~`；
   - 空格编码为 `%20`；
   - `*` 编码为 `%2A`；
   - `+` 编码为 `%2B`，`:` 编码为 `%3A`。
4. 拼成 `encodedKey=encodedValue`，用 `&` 连接，得到规范字符串。
5. 以 SK 为密钥，对规范字符串做 HMAC-SHA1，输出 Base64。
6. 最后将 `sign` 放入 URL Query，并将其余表单参数作为请求 Body 发送。

`sign_type` 参与签名，其值为 `HmacSHA1`。字段名与值均以原始值参与排序和编码，不使用 `URLSearchParams` 默认的 `+` 空格编码作为签名编码。

#### 响应判断

- 先要求 HTTP 2xx 且 JSON 可解析，存在 `response` 对象。
- 显式检查 `response.result_code`；只有大小写不敏感等于 `OK` 才视为业务成功，不能只看 HTTP 状态码。
- 业务失败时保留安全的 `result_code`、`result_msg` 和 `req_msg_id`（做长度限制与密钥脱敏），转换成用户可读的中文提示。
- 当前版本依赖 HTTPS 与 `result_code` 检查，尚未启用网关响应签名校验；后续如确认响应签名规则，可在客户端补充。
- 不跟随跨域重定向，设置 `redirect: "error"`，避免把带凭证的请求转发到意外地址。

#### 超时、重试与限流

- 模型列表：超时 10 秒；用量查询：总超时 15 秒；登录校验：覆盖“模型列表 + 用量查询”的总超时 10 秒。
- 只对网络错误、429、5xx 做默认 1 次指数退避重试（`DEFAULT_MAX_RETRIES = 1`）；尊重 `Retry-After`，并受总截止时间约束。
- 400、401、403、业务 `result_code` 非 `OK` 不自动重试。
- 所有请求都有超时；支持把外部 `AbortSignal` 传给 `fetch`，在 Magpie 取消时停止。
- 响应体超过 5 MB 时拒绝解析，避免异常响应占用内存。

### 4.7 错误处理

| 场景 | 处理 | 用户提示要点 |
| --- | --- | --- |
| API Key 为空/401/403 | 登录失败；`provider.models` 标记重新登录 | API Key 无效、被禁用或已重置 |
| 模型列表 429/5xx/超时 | 有限重试后保留基础列表 | 模型列表暂时不可用，稍后重试 |
| `tokenId` 不是 `token-` 格式 | 登录前校验失败 | 请填写控制台显示的 API Key ID，不是 API Key 明文 |
| `tokenId` 不存在/已删除 | 登录或用量查询失败 | 检查 API Key ID 是否属于当前账号且未删除 |
| AK/SK 验签失败 | 用量查询失败 | 检查 AK 与 SK 是否配对、是否有多余空格 |
| OpenAPI 权限不足 | 用量查询失败 | 检查服务账号的 DTMaaS OpenAPI 只读权限以及租户/空间 |
| 时间范围不合法 | 插件预校验 + 服务端校验 | 说明 5 分钟对齐、90 天与最近 3 个月限制 |
| 429/5xx/超时 | 有限重试 | “用量查询暂时失败，稍后重试”，不把账号标为失效 |
| 非 Token 模型 Token 为空 | 显示为不适用 | 不显示为 0，不参与误导性合计 |
| 返回非法 JSON 或缺少 `response` | 作为上游错误处理 | 不输出原始响应体，避免敏感信息泄露 |
| 部分分页失败 | 显示已知部分并标记不完整 | 明确“未完整加载”，不伪装成完整汇总 |

关键原则：用量查询失败只影响额度卡片，**不影响模型列表和模型调用**。

### 4.8 代码结构

插件运行在 Bun 上，实现采用原生 ESM JavaScript + JSDoc 类型即可，无构建步骤、无运行时第三方依赖，便于从 npm 或 Git 仓库直接加载。

```text
.
├── index.mjs                 # 插件入口，导出 AntdigitalMaasPlugin
├── assets/
│   └── icon.png              # 蚂蚁数科 64×64 图标（同时内嵌到 package.json 的 magpie.icon）
├── src/
│   ├── constants.mjs         # Endpoint、Provider ID、默认值
│   ├── errors.mjs            # MaasPluginError 错误类型
│   ├── redact.mjs            # 密钥与日志脱敏、文本截断
│   ├── time.mjs              # 5 分钟对齐、北京时间、3 个月裁剪
│   ├── sign.mjs              # RFC 3986 编码与 HMAC-SHA1 签名
│   ├── http.mjs              # 超时、取消、重试延迟、响应解析
│   ├── openapi-client.mjs    # 网关请求、响应校验、错误分类
│   ├── models.mjs            # 模型拉取、补全、映射
│   ├── usage.mjs             # 时间窗口、分页、聚合、Magpie 映射
│   ├── auth.mjs              # prompts、authorize、loader、usage、action
│   └── plugin.mjs            # 插件钩子装配、options 归一化
├── test/
│   ├── helpers.mjs           # 测试响应、时钟、合成凭证
│   ├── sign.test.mjs
│   ├── time.test.mjs
│   ├── openapi-client.test.mjs
│   ├── models.test.mjs
│   ├── usage.test.mjs
│   └── plugin.test.mjs
├── docs/
│   └── maas-magpie-plugin.md
├── package.json
└── README.md
```

测试使用 Node.js 内置的 `node:test` 与 `node:assert/strict`；`package.json` 显式列出 6 个 `test/*.test.mjs` 文件（避免 Windows 下通配符不展开），通过注入 `fetch`、时钟与合成凭证实现离线测试，不要求安装 JDK 或任何 Java 工具。

### 4.9 配置项（插件 options）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `usageWindowDays` | `7` | 用量统计天数；限制在 1–90，超出最近 3 个自然月时自动缩短并在卡片提示 |
| `maxModelWindows` | `10` | 卡片展示的模型数量上限；0 表示不限制，其余合并为“其他模型（N 个）”；非 0 值限制在 1–100 |
| `includeConsoleActions` | `true` | Magpie 支持卡片操作时是否返回控制台链接 |

AK、SK、API Key、`tokenId` 不放入插件 options，也不从环境变量隐式读取，统一由 Magpie 登录流程管理。

## 5. 额度展示方案（Token Plan for Agent：标注 Credit，不伪造额度）

### 5.1 公开接口能够证明什么

`antdigital.dtmaas.apikey.usage.query` 能证明的是：

> 在指定时间和指定 `tokenId` 下，每个模型被调用了多少次、产生了多少 Token。

它不能证明：

- 这个账号或 API Key 的套餐总额度；
- 已用 Credits 或剩余 Credits；
- 预付余额或授信额度；
- 按量付费账单金额；
- 套餐到期时间、重置时间或加购包余额。

因此，直接展示“总额度/剩余额度”会制造虚假精度，也会让 Magpie 错误地参与路由或停用账号。

### 5.2 已选方案

用户实际使用 Token Plan for Agent（预付费，单位 Credit），但公开接口只能提供可观测的 Token 用量。因此采用“标注 Credit 套餐，只展示真实 Token 与调用次数”：

- 卡片 `plan` 显示 `Token Plan for Agent · Credit`，并增加 `Credit 额度` 说明窗口；
- 展示调用次数、总 Token、输入/输出/缓存 Token，以及按模型明细；
- 在 Magpie 支持卡片操作时提供“打开用量页”“打开 Token Plan 页”“打开 API Key 页”三个只读链接，方便查看官方总额度、Credit 余额与账单；
- 不设置 `balance`、`used`、`amount`、`limit`，所有窗口都设置 `aside: true`；
- 不实现 Credit 估算，不把 Token 换算成 Credit，不提供自填参考预算，不调用控制台私有接口。

### 5.3 未来扩展点

将“数据获取”和“Magpie 展示映射”解耦：

- 现在：已按 Token Plan for Agent 展示套餐标签与 Credit 说明，但 `UsageSnapshot` 仍只有已观测的调用次数和 Token；
- 以后若出现官方 Credit 额度接口：新增适配器填充 `quota` / `balance` / `credits` 字段，再映射到 Magpie 的 `balance` 或 `used + limit`，并保留 `unit: "Credit"`；
- 在没有官方来源之前，不增加估算或总额度展示。

## 6. 安全设计

1. **零密钥落盘副本**：插件不写配置文件、不写缓存文件、不写日志副本；凭证只由 Magpie 自身凭据存储管理。
2. **最小暴露**：
   - API Key 只在发往 `maas-api.antdigital.com` 的 `Authorization: Bearer` 头中使用；
   - 绝不使用文档允许但易泄露的 `?apiKey=` 查询参数；
   - AK/SK 只用于 `openapi.antdigital.com` 的本地签名；
   - `tokenId` 只作为 OpenAPI 表单参数，不作为认证凭证。
3. **日志与错误脱敏**：绝不记录 API Key、AK、SK、签名原文、完整 URL、`Authorization` 头或表单 Body。错误信息输出前用已知密钥值做替换脱敏，并限制上游错误文本长度。
4. **缓存安全**：缓存键只使用 SHA-256 哈希或账号 ID；避免通过缓存键、对象键暴露凭据。
5. **固定端点与 HTTPS**：只访问文档中的官方域名；不接受用户自定义任意 URL；不关闭 TLS 校验；禁止跨域重定向。
6. **无遥测**：不向任何第三方发送凭证或用量数据。
7. **最小权限提示**：引导用户为服务账号授予只读的 DTMaaS OpenAPI 权限；提醒 SK 只能保存在受控环境。
8. **本机存储说明**：登录后 Magpie 会把 API Key 与 `metadata` 保存在本机插件凭据中（文档提到 `plugin-auth.json`）。仓库 `.gitignore` 已忽略 `plugin-auth.json`、`auth.json` 与 `.env*`，README 也提醒用户保护 Magpie 配置目录和备份，不要在共享环境中保留个人凭证。

## 7. 测试与验收

### 7.1 自动化测试

测试命令：`npm test`。共 72 项离线测试（6 个测试文件，均通过），不包含真实密钥，不要求安装 JDK 或任何 Java 工具。

| 文件 | 数量 | 覆盖内容 |
| --- | --- | --- |
| `test/sign.test.mjs` | 6 | 参数排序、RFC 3986 编码、`+`/`:`/空格/`*`/`~`、空值剔除、`sign_type` 参与签名、Base64 输出、`req_time` 与 `req_msg_id` 格式、跨语言黄金向量 |
| `test/time.test.mjs` | 8 | 10:02–10:18 对齐、整 5 分钟边界、当前时刻退一个区间、7 天默认与 90 天上限、最近 3 个自然月裁剪、月末日期、跨日、登录校验窗口 |
| `test/openapi-client.test.mjs` | 14 | 签名 POST 与响应字段、`req_msg_id` 回退、HTTP 200 但 `result_code != OK`、非法 JSON、缺 `response`、401/403/429/500、`Retry-After`、超时、取消与重试中断、错误分类与脱敏 |
| `test/models.test.mjs` | 15 | OpenAI 主列表去重、Anthropic 补全分页、游标重复、补全失败降级、401/403 与 429 重试、非法响应、字段映射、不写 `cost`/`free`、图像/视频/语音/嵌入/重排分类、显式能力字段、错误脱敏 |
| `test/usage.test.mjs` | 13 | 多页 `total`、snake_case/camelCase 字段、跨页去重、空页与非 Token 模型、后页失败保留部分结果、首页失败、页数上限截断、取消传播、数值 `0` 与 `null`、汇总文案、Credit 说明窗口、`aside` 窗口与“其他模型”、错误分类 |
| `test/plugin.test.mjs` | 16 | 入口导出、options 归一化、provider 注册不覆盖、四项 prompt 与输入校验、登录双校验与凭证隔离、取消、loader、动态模型与 401/403 标记、Token Plan 标签、usage 缓存与并发去重、错误保留登录态、缺失 metadata、三个卡片操作开关与 URL |

测试使用明确构造的合成凭证（如 `["unit","api","key","0001"].join("-")`），不读取环境变量或本机 Magpie 配置。

### 7.2 真实只读冒烟（人工）

当前环境没有可用的 API Key 与 `tokenId`，因此本次未执行真实 MaaS 调用；已完成离线测试与隔离 HOME 下的 Magpie 插件加载冒烟。接入真实账号时按以下步骤验证，真实密钥只通过本机交互输入，不写入仓库、命令行历史、CI secret 或截图：

1. `magpie plugin add ./`
2. `magpie plugin login antdigital-maas`
3. `magpie provider test antdigital-maas`
4. 发送一条最小 Chat Completions 请求，验证模型可调用。
5. `magpie quota`，核对汇总与按模型用量，与 OpenAPI 原始响应人工比对。
6. 核对错误场景：无效 API Key、无效 `tokenId`、无权限 AK/SK 均给出脱敏且可操作的提示。

### 7.3 验收标准

- 仓库与构建/测试流程不依赖 Java、JDK、Maven 或 JAR。
- 四项凭证全部在 Magpie 登录流程中采集；API Key 不出现在 `metadata`。
- 模型列表来自 API Key，模型调用只使用 API Key。
- 用量查询使用 AK/SK + `tokenId`，所有时间、分页、空值规则符合本文档。
- `auth.usage` 不伪造总额度，不把未知 `used` 写成 0，不参与 Magpie 路由。
- 卡片显示 `Token Plan for Agent · Credit` 套餐标签与 Credit 说明窗口，但数值只用真实 Token 与调用次数；不出现伪造的 Credit 余额、总额度或估算值。
- 用量查询失败不影响模型调用和模型列表。
- 自动化测试在隔离环境中通过；错误日志和测试快照中无真实密钥。
- 本机 Magpie 能加载插件并注册 `antdigital-maas`；真实模型调用与用量卡片核对待接入真实账号后完成。

## 8. 实施计划

| 阶段 | 内容 | 产物 | 状态 |
| --- | --- | --- | --- |
| M0 | 调研与设计评审 | 本文档与 README | 已完成 |
| M1 | OpenAPI 签名与客户端 | `sign.mjs`、`openapi-client.mjs`、黄金向量测试 | 已完成 |
| M2 | 插件核心 | `index.mjs`、`plugin.mjs`、`auth.mjs`、模型列表、用量映射 | 已完成 |
| M3 | 错误处理与安全 | `http.mjs`、`redact.mjs`、重试、超时、缓存、脱敏、失败降级 | 已完成 |
| M4 | 验证与打包 | 72 项离线测试、Magpie 沙箱加载冒烟、README 使用说明 | 已完成（真实账号联调待进行） |
| M5 | 未来扩展 | 官方 Credit 数据源适配、价格展示、额外配置项（后续需求） | 待后续需求 |

## 9. 实现说明与已知限制

1. **四项凭证均手动填写**：登录采集 MaaS API Key、AK、SK、API Key ID（`tokenId`，格式 `token-xxx`）。公开文档没有用 AK/SK 自动获取 API Key 明文或 `tokenId` 的接口；控制台私有接口依赖浏览器 IAM 登录态，未纳入插件。
2. **用量展示范围**：用户实际使用 Token Plan for Agent（预付费，单位 Credit）；卡片显示套餐标签与 Credit 说明，但公开接口只返回调用次数与 Token，不返回 Credit 总额度、余额或扣减，因此不估算或展示 Credit 数值，并提供控制台入口。
3. **默认统计窗口**：默认最近 7 天，可通过 `usageWindowDays` 配置为 1–90 天；超过最近 3 个自然月时自动缩短并在卡片中提示。
4. **模型卡片数量**：默认展示按总 Token 降序排序的前 10 个模型，其余合并为“其他模型（N 个）”；`maxModelWindows: 0` 表示不限制。
5. **价格与免费模型**：不展示价格（CNY 阶梯 `priceInfo` 不映射为 Magpie USD `cost`）；不设置 `free: true`，因为公开模型列表没有可靠的免费判定字段。
6. **真实账号联调**：当前环境没有 API Key 与 `tokenId`，未执行真实 MaaS 调用；已完成 72 项离线测试、敏感信息扫描与 Magpie 沙箱加载验证。
7. **响应签名**：当前依赖 HTTPS 与 `result_code` 校验，未实现网关响应签名校验。

## 10. 参考资料

- Magpie 插件开发文档（中文）：<https://usemagpie.ai/docs/zh/plugins>
- MaaS 快速接入：<https://maas.antdigital.com/docs/quick-access>
- MaaS 获取模型列表：<https://maas.antdigital.com/docs/get-model-list>
- MaaS 查询模型用量：<https://maas.antdigital.com/docs/platform-api/query-api-usage>
- MaaS 获取 AK/SK 指南：<https://maas.antdigital.com/docs/platform-api/get-ak-sk>
- MaaS 获取 API Key：<https://maas.antdigital.com/docs/console/api-key>
- MaaS Token Plan for Agent 控制台：<https://maas.antdigital.com/console/token-plan-agent>
- AntChain Java SDK：`com.antgroup.antchain.openapi:openapi-antdigital-dtmaas:1.0.0`（源码审计版本）
