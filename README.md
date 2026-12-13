# 审批台：模板设计、串行审批与网站权限联调

管理员设计表单、指定审批顺序并发布模板。外部网站的后端携带已登录账号信息调用申请接口；全部审批同意后，审批台向网站发送签名结果通知，由网站实际开通权限。任意一位驳回即结束。

- 管理员面板：[approval.chenmilin.xyz/admin](https://approval.chenmilin.xyz/admin)
- 模拟 AI 网站：[ai-access-demo.2648740368-855.workers.dev](https://ai-access-demo.2648740368-855.workers.dev/)
- 原有记录：[approval.chenmilin.xyz](https://approval.chenmilin.xyz/)
- 备用面板：[Workers 默认地址](https://feishu-approval.2648740368-855.workers.dev/admin)

## 亲自体验

1. 在模拟网站输入现有管理员密钥，开启独立测试会话。网站自动生成账号，姓名与账号编号由后端提供。
2. 选择 AI 功能，填写理由并提交。此时功能仍不可使用。
3. 打开管理员面板，进入「串行审批」，选择刚提交的申请。
4. 点击「模拟同意」，确认流程进入第二人，功能仍不可用；再次同意后，原网站收到结果并开通功能。
5. 也可申请另一项功能，选择「模拟驳回」，确认后续环节取消且权限不开通。

示例模板 `ai-access` 的两位审批人是虚构人员。模拟审批只允许管理员操作。真实飞书模式必须由管理员配置真实 `user_id`；本轮联调没有给实际同事发送测试消息。模拟网站的「开始使用」会真正检查数据库权限，返回模拟内容，不调用付费 AI。

## 表单与审批能力

画布支持点击添加、拖入字段、拖动排序、上下移动、删除，以及字段属性编辑。组件包括单行、多行、数字、下拉与日期，可设置标识、必填和选项。审批人可以调整先后顺序，也可尝试读取飞书指定部门的人员；读取结果受现有应用通讯录权限和可见范围控制。

草稿保存与发布分开。每份申请保存发布版本、表单规则、审批人和结果通知配置的快照；后续改模板不会修改在途申请。模板各有独立调用凭证，可在「网站接入」中查看或更换。外部调用不能指定审批人、顺序、通知地址或审批结果。

线上读取默认部门的人员目前返回飞书错误 `40004`，尚未核实具体原因；真实人员选择仍需核对部门编号、应用权限及可见范围。本轮通过的是模拟人员联调，不宣称已经完成真实部门通讯录接入。

## 源码结构

```text
web/
  studio/                 管理员界面：HTML、样式与交互分开
  demo/                   模拟 AI 网站
  history/                原有历史工作台
src/
  index.js                审批 Worker 入口与飞书回调分流
  routes/                 HTTP 接口、历史工作台
  services/templates.js   表单校验、草稿发布与接口凭证
  services/workflows.js   审批创建、串行状态流转
  services/outbox.js      通知送达、失败重试
  integrations/           飞书认证、消息和卡片
  demo/index.js           模拟网站后端：传入身份、接收通知、检查权限
  legacy/                 已拆分的旧审批逻辑，兼容旧接口
  lib/                    HTTP 与加密工具
migrations/               可重复执行的数据库结构变更
tests/                    SQLite、跨网站链路与加密回调集成测试
scripts/                  本地预览、部署准备、线上验收
backup/                   更新前的代码备份，仅供回退参考
```

`worker.js` 与 `dist/demo-worker.js` 是自动生成的部署产物，已被 Git 忽略。日常编辑 `src/` 和 `web/`，无需维护或手动粘贴整个打包文件。`src/generated/` 同样由构建生成。

## 本地开发

使用 Node.js 24：

```powershell
cd D:\code_project\light-approval-gateway\light-approval-gateway
npm ci
npm test
npm run dev
```

本地审批台：`http://127.0.0.1:8792/admin`；模拟网站：`http://127.0.0.1:8794/`；测试密钥：`local-preview-key`。本地服务使用内存 SQLite 和模拟飞书，重启清空数据，不使用生产密钥。

`npm ci` 用于首次安装依赖或依赖变更后；平时启动执行 `npm run dev` 即可。命令会先生成 Worker 文件再启动两个本地网站，不需要先运行 `npm run build`。修改源码后在终端按 `Ctrl+C`，重新运行 `npm run dev`，然后刷新网页查看变化。退出本地服务也使用 `Ctrl+C`。

`npm test` 会先构建两份 Worker。覆盖原有接口兼容、串行顺序、审批人/卡片鉴权、驳回终止、并发互斥、版本快照、接口凭证隔离、重复提交、通知失败重试、通知签名、测试账号隔离等。飞书测试使用真实 AES 加解密与模拟网络返回；不能代替真人飞书客户端验收。

## 接口约定

```http
POST /api/submit/ai-access
Authorization: Bearer <该模板的调用凭证>
Content-Type: application/json

{
  "external_id": "业务网站生成的唯一申请编号",
  "applicant": {"id": "业务网站的账号编号", "name": "申请人姓名"},
  "fields": {"feature": "AI 写作助手", "reason": "工作需要"}
}
```

`external_id` 在同一个模板内唯一，网络重试应复用同一编号与内容。相同内容返回已有审批单，不再重复通知；同一编号换内容会被拒绝。网站应从登录会话中获取申请人身份，不接受浏览器自行冒填账号。调用凭证只保存在网站后端。

- `GET /api/submit/:slug/schema`：读取已发布字段规则，需要该模板凭证。
- `GET /api/submit/:slug/requests/:id`：查询该模板下的申请，需要该模板凭证。
- `/api/workflows/*`：模板、审批记录、模拟操作、通知重试等管理员接口，需要管理员密钥。
- 原 `/api/approvals` 和 `/api/feishu/callback` 保留兼容。

结果通知为 `POST`，包含 `event_id`、`approval_id`、`external_id`、`template_slug`、`status`、`applicant`、`fields` 等字段。使用原始请求正文验签：

```text
X-Approval-Timestamp: Unix 秒时间戳
X-Approval-Signature: HMAC-SHA256(通知密钥, 时间戳 + "." + 原始正文)，十六进制
```

接收网站应检查时间窗口、签名、原申请账号和功能，并以 `event_id` 去重，成功持久化后返回 2xx。模拟网站已实现这些检查；只有 `approved` 会开通，`rejected` 不会授予权限。通知不跟随重定向。

### 知文收费模板

在 D1 应用 `0002_workflow_decision_fields.sql`，并将 Worker 变量 `NOWPAY_APPROVAL_TEMPLATE_SLUG` 配成知光收费模板的 slug。该模板的飞书卡片支持终审填写即刻收商品 ID，并支持各环节填写驳回原因。通过或拒绝时，审批决定和回填数据同时落库，结果通知在原有签名载荷中增加 `decision_fields.nowpayProductId` 或 `decision_fields.rejectReason`。

## 通知可靠性

审批状态变化、下一环节和待发送任务在同一个 D1 事务中落库，以唯一动作标识防止并发重复处理。通知即时发送，失败保留日志并退避重试；每 5 分钟的 Cron 扫描到期任务。最多自动尝试 10 次，之后由管理员点击「重试失败通知」。

「审批通过」与「结果通知已送达」独立展示。第三方接收接口应先持久化开通操作，再返回成功，不能仅收到 HTTP 请求就宣称已开通。飞书消息使用固定 `uuid` 去重；飞书的去重窗口有限，无法承诺跨越所有故障场景的绝对一次送达，但审批状态本身通过原子条件更新防止重复决策。

## 部署与 GitHub 管理

此目录是 Git 仓库 `Crazy-ChenMiLin/light-approval-gateway`，目前 GitHub 仓库为公开仓库。提交源码、配置、迁移和依赖锁文件；不要提交 `.env.production`、`.dev.vars`、管理员密钥或飞书密钥，忽略规则已覆盖这些文件。`origin`、Cloudflare GitHub 应用授权和两个 Worker 的构建触发器已配置；首次推送后仍需检查实际构建结果。

本地修改并测试后，自行提交和推送：

```powershell
git status
git add .
git commit -m "描述这次修改"
git push origin main
```

两个 Worker 已分别连接同一个仓库，构建设置如下，日后可在 Cloudflare 对应 Worker 的 **设置 → 构建** 中查看：

| 设置 | 审批台 `feishu-approval` | 模拟网站 `ai-access-demo` |
| --- | --- | --- |
| 仓库 | `Crazy-ChenMiLin/light-approval-gateway` | 同左 |
| 生产分支 | `main` | `main` |
| 根目录 | `/`（或留空） | `workers/demo` |
| 构建命令 | `npm test` | `cd ../.. && npm ci && npm test` |
| 部署命令 | `npm run deploy` | `cd ../.. && npm run deploy:demo` |

Workers Builds 会依据根目录中的 Wrangler 配置核对 Worker 名称；因此模拟网站配置放在 `workers/demo/wrangler.jsonc`。两个目录都包含 `.nvmrc`，选择 Node.js 24。审批台根目录有 `package-lock.json`，Cloudflare 构建环境会自动安装依赖。模拟网站的构建命令显式返回仓库根目录安装依赖。

推送到 `main` 会分别触发两个 Worker 的构建和部署；可在 Cloudflare 对应 Worker 的构建记录查看结果。GitHub 仓库尚未收到项目源码，已有线上 Worker 继续运行；首次将源码推送后，应检查两个 Worker 的首次构建及部署结果。部署令牌 `Approval Workers Builds` 对该 Cloudflare 账户的 Worker 脚本有编辑权限，无自动到期时间，可在 Cloudflare API 令牌页面管理。

连接检查时，Cloudflare 页面提示获取 GitHub 用户或组织详情出错，但手动构建日志显示已成功克隆仓库；由于当前仓库尚无 `package.json`，测试构建在执行 `npm test` 时结束，未执行部署。首次推送后仍需检查自动触发和完整部署是否成功，如有失败请查看 Cloudflare 构建日志。

本地授权 Cloudflare CLI 后也可以部署：

```sh
npx wrangler d1 migrations apply feishu-approval-db --remote
npm run deploy
npm run deploy:demo
```

现有管理员和飞书密钥继续留在 Cloudflare。新增配置：

| Worker   | 配置                             | 用途                                   |
| -------- | -------------------------------- | -------------------------------------- |
| 审批台   | `APP_CRYPTO_KEY`（secret）       | 加密模板调用凭证与通知密钥，需妥善备份 |
| 审批台   | `DEMO_CALLBACK_SECRET`（secret） | 初始化示例模板时使用的结果通知密钥     |
| 审批台   | `DEMO_URL`                       | 模拟网站地址                           |
| 模拟网站 | `SUBMIT_KEY`（secret）           | `ai-access` 模板的提交凭证             |
| 模拟网站 | `CALLBACK_SECRET`（secret）      | 验证审批结果通知                       |
| 模拟网站 | `APPROVAL_URL`、`TEMPLATE_SLUG`  | 审批网站与模板路径                     |

生产密钥目前保存在 Cloudflare；先前生成的部署密钥备份位于旧项目目录 `C:\Users\26487\Documents\Cloudflare\feishu-approval\.env.production`，不会复制到此仓库或提交到 GitHub。不要随意更换 `APP_CRYPTO_KEY`，否则已有加密凭证无法解密。若更换模板调用凭证，需同步更新模拟网站的 `SUBMIT_KEY`。`--keep-vars` 用于保留已在 Cloudflare 设置的运行时变量；已有密钥也应继续保留在 Cloudflare。

`scripts/live-smoke.ps1` 从用户现有的本地配置笔记读取管理员密钥，在线验证通过/驳回两条链路，生成 `artifacts/live-verification.json`，不打印凭证。该脚本会创建线上模拟测试记录，正常本地预览和 GitHub 部署无需运行。`scripts/connect-demo.ps1` 是此前初始化模拟网站使用的辅助脚本，需要本地准备生产密钥文件，日常部署无需运行。

## 回退

优先通过 Cloudflare 部署历史回退审批 Worker。更新前历史面板的完整代码是 `backup/worker-dashboard-v1.js`，最初版本是 `backup/worker-original.js`。本次只新增表，旧表与记录保持不变，回退旧代码无需删除新表。模拟网站可单独回退，不影响旧审批接口。
