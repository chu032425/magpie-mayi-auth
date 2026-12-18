# magpie-mayi-auth

![蚂蚁数科图标](assets/icon.png)

蚂蚁数科 MaaS（DTMaaS）的 [Magpie](https://usemagpie.ai/docs/zh/plugins) / OpenCode 订阅插件，提供模型接入、动态模型列表与模型用量展示。

- Provider ID：`antdigital-maas`
- 展示名称：蚂蚁数科 MaaS
- 包名：`magpie-mayi-auth`
- 导出：`AntdigitalMaasPlugin`
- 插件图标：蚂蚁数科官方 64×64 图标，已内嵌到 `package.json` 的 `magpie.icon`
- 运行时：原生 ESM JavaScript（Magpie 自带 Bun；离线测试兼容 Node.js 20+），**不依赖 Java / JDK**，无第三方运行时依赖

## 功能

- 使用 MaaS API Key 接入 `https://maas-api.antdigital.com/v1`（OpenAI 兼容协议）。
- 通过 API Key 动态拉取模型列表：以 `compatible-mode/v1/models` 为主列表，并用 `v1/models` 分页补全显示名、上下文/输出上限与发布日期。
- 按模型 ID、显示名和接口能力字段识别模型类型，为图像、视频、语音合成与语音识别模型写入对应的 Magpie 能力，使其出现在供应商编辑器的“图像模型 / 视频模型 / 语音”分类中，而不是只落在“其他”分组。
- 使用 AK/SK 本地生成 `HmacSHA1` 签名，调用 OpenAPI `antdigital.dtmaas.apikey.usage.query` 查询指定 API Key ID（`tokenId`）的用量。
- 在 Magpie 卡片中展示最近 N 天的调用次数、总 Token、输入/输出/缓存 Token，以及按模型明细。
- 按 Token Plan for Agent（预付费）套餐显示 `Token Plan for Agent · Credit` 标签与 Credit 计费说明；因公开接口不返回 Credit 额度，提供控制台入口查看真实总额度与余额。
- 仅在 Magpie 支持卡片操作时提供“打开用量页”“打开 Token Plan 页”“打开 API Key 页”三个只读链接。

## 登录凭证

登录时需要填写四项，全部为必填：

| 字段 | Prompt key | 获取方式 | 用途 |
| --- | --- | --- | --- |
| MaaS API Key | `apiKey` | MaaS 控制台 API Key 页面手动复制 | 模型列表与模型推理 |
| AccessKey ID | `accessKeyId` | 服务账号 AK/SK 页面 | OpenAPI 请求身份 |
| AccessKey Secret | `accessKeySecret` | 服务账号 AK/SK 页面 | 本地 HMAC-SHA1 签名 |
| API Key ID | `tokenId` | 控制台 API Key 列表中的 `token-xxx` | 指定要查询用量的 API Key |

公开文档没有提供“用 AK/SK 获取 API Key 明文或 `tokenId`”的接口；在无法自动获取时，需要手动从控制台复制。API Key 保存于 Magpie 账号 `key`，AK/SK 与 `tokenId` 保存于该账号的 `metadata`，由 Magpie 本机凭据存储管理。

## 安装与使用

```powershell
# 在仓库目录本地安装
magpie plugin add .

# 或通过 GitHub 仓库安装
magpie plugin add github:chu032425/magpie-mayi-auth

# 登录（按提示依次输入 API Key、AK、SK、tokenId）
magpie plugin login antdigital-maas
```

登录后会先校验 API Key 能否获取模型列表，再用 AK/SK + `tokenId` 对最近一个完整 5 分钟区间执行一次只读用量查询；两项均成功才会保存登录信息。

## 配置项

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `usageWindowDays` | `7` | 用量统计天数，范围 1–90；超出最近 3 个自然月时自动缩短并在卡片中提示 |
| `maxModelWindows` | `10` | 卡片展示的模型数量上限；`0` 表示不限制，其余模型合并为“其他模型（N 个）” |
| `includeConsoleActions` | `true` | 当 Magpie 支持卡片操作时，是否返回控制台链接 |

## 卡片展示内容

- 套餐标签：`Token Plan for Agent · Credit`（通过 Magpie 的 `plan` 字段显示在卡片标题旁）。
- 汇总窗口：`模型用量（近 N 天）`，展示调用次数、总 Token、输入/输出/缓存 Token，以及北京时间“截至”时间、汇总延迟提示。
- Credit 说明窗口：`Credit 额度`，明确显示 `Token Plan for Agent（预付费）· 计费单位 Credit · 公开接口不返回总额度、Credit 余额或扣减，请在控制台查看`。
- 模型窗口：按总 Token 降序（其次调用次数降序）展示各模型的调用次数与 Token 明细；超过上限的模型合并为“其他模型”。
- 所有窗口均设置 `aside: true`，不传 `used`、`amount`、`limit`、`balance`、`unit`，不参与 Magpie 限额判断或账号路由。
- 不把 Token 换算或改标为 Credit，不展示或估算账户总额度、Credit 余额或扣减；这些数据需点击卡片上的“打开 Token Plan 页”到控制台查看。
- 非 Token 计量模型显示“Token 不适用”，不会把空值当成 `0`；未取完全部分页时明确标注“未完整加载”。
- 用量查询失败时返回脱敏错误信息与 `windows: []`，并保持 `signIn: "kept"`，不影响模型列表与模型调用。

### 关于免费模型与价格

- 模型列表没有可靠的免费标记；`priceInfo` 缺失或单价为 `0.00` 都不能证明模型免费，因此插件不设置 `free: true`。
- `priceInfo` 是人民币（CNY）/百万 Token 的阶梯价，不是 Credits 扣减，也不等同于 Magpie 按美元解释的 `cost`；插件不会把它写入模型 `cost`。

### 关于模型分类

- MaaS 的模型列表没有稳定的 `type` / `modalities` 字段，`capabilities` 当前也返回 `null`；插件使用保守的 ID/显示名规则分类，并在接口以后返回能力字段时优先采用接口数据。
- 分类只影响 Magpie 的展示与调用入口，不改变实际模型 ID；请求仍发往 MaaS 的原始模型。
- Magpie 目前通过模型 ID 识别“语音识别”模型。为使 `fun-asr-*`、`paraformer-*` 等不含 `transcribe` / `whisper` 的模型进入“语音转文字”，插件会在列表 ID 末尾追加 `-transcribe`，同时把 `api.id` 保持为真实 MaaS 模型 ID；实际请求不会带这个后缀。
- Magpie 目前只从实时拉取的供应商列表或内置 preset 生成“嵌入模型 / 重排序模型”行，不读取插件提供的这两类模型。若把它们标成非对话模型会让它们从 Magpie 中完全消失，因此插件保留其可见性；`gte-rerank-*`、`text-embedding-*` 等仍会出现在供应商模型列表里，但可按模型 ID 在 `/v1/embeddings`、`/v1/rerank` 调用。

## 能力与限制

- 官方 Java SDK `com.antgroup.antchain.openapi:openapi-antdigital-dtmaas:1.0.0` 只有 `antdigital.dtmaas.apikey.usage.query` 一个业务能力，没有模型列表、API Key 管理、账单或额度接口；本插件用 Node 内置 `fetch` 与 `node:crypto` 等价实现，不损失功能。
- 截至 2026-12-18，公开接口无法获取 API Key 明文、`tokenId`、账号总额度、剩余额度或 Credit 扣减。
- 当前账号使用 Token Plan for Agent（预付费），官方计费单位是 Credit；插件在卡片标注该套餐与 Credit 单位并提供控制台入口，但公开接口只返回调用次数与 Token，因此数值仍只展示真实 Token 与调用次数，不估算或伪造 Credit 额度。
- 本环境未进行真实 MaaS 调用（缺少可用的 API Key 与 `tokenId`）；已完成离线自动化测试与 Magpie 沙箱加载验证。首次使用请在本机执行 `magpie plugin login antdigital-maas` 并按提示核对结果。

## 测试

```powershell
npm test
```

离线测试覆盖签名与跨语言黄金向量、时间窗口、OpenAPI 客户端、模型列表映射、用量分页聚合、插件登录/loader/usage/action 与凭据脱敏，不需要 Java/JDK 或真实密钥。

## 安全提醒

- 不要把 API Key、AK/SK、`tokenId` 写入仓库、脚本、日志或截图；提交前请确认没有 `.env`、`auth.json`、`plugin-auth.json` 等本机凭据文件。
- 插件自身不落盘保存凭证、不写日志文件、不向第三方发送数据；日志与错误文本会对已知密钥及常见密钥模式做脱敏。
- 所有请求固定访问官方 HTTPS 域名，禁用跨域重定向，支持超时、有限重试与取消信号。
- 登录后 Magpie 会在本机保存凭证，请保护好 Magpie 配置目录与备份。

## 文档

- [调研、接口说明与插件设计文档](docs/maas-magpie-plugin.md)
