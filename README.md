# 渔港码头卸鱼过磅—分账结算系统

把「凌晨回港卸鱼 → 过磅定价 → 第三方支付回调 → 多方分账 → 月底对账」这条线重写的一套可演练服务。
TypeScript + Express + SQLite（Node 内置 `node:sqlite`，**零原生编译依赖**），并自带一个可故意
制造重复推送 / 乱序 / 推一半超时的假第三方支付服务和一整晚的端到端演练脚本。

## 要解决的核心问题

- 支付方**重复回调**导致一笔钱被分多次 → 按 `支付流水号 + 事件号` 去重，只追加、不重复入账。
- 回调**乱序**（先推退款再推支付成功）→ 事件全部落库后按支付侧事件号重放，推导确定的最终态。
- 分给船主/船员/码头/冰厂/油款的钱加起来**必须正好等于货款** → 整数分 + 大余数法 + 零头归船主，恒等有断言。
- 有争议 → **整笔红冲**（留痕）后重新分账，新版本计划覆盖旧版本。

## 运行环境

- Node ≥ 22（开发验证于 Node 24，使用内置 `node:sqlite`，无需 Visual Studio 工具链）
- 安装：`npm install`（仅 express + tsx/typescript，无原生模块）

## 一键演练（推荐）

```bash
npm run drill        # 等价 npx tsx src/scripts/drill.ts
```

脚本会：清库 → 造出 18 条船/合伙协议/扣水率/整点挂牌价/整晚冰油价/37 张过磅单（含整单退回）
→ 起业务 API(4000) 和假支付(4100) → 打印过磅与分账明细 → 对 34 笔交易注入四类回调故障
→ 一笔争议冲正 → 全晚对账，终端逐笔打印分账明细与对账结论，末尾给出总账是否平衡。

其它脚本：

```bash
npm run selftest     # 金额恒等式单元自检（零头归船主、大余数分摊守恒、比例守卫）
npm run reset        # 删除 data/ 下数据库文件
npm run seed         # 只灌基础数据并打印概况
npm run api          # 仅启动业务 API（http://localhost:4000）
npm run mockpay      # 仅启动假支付服务（http://localhost:4100）
npm run typecheck    # tsc --noEmit
```

## 关键业务规则落地

### 1. 过磅与定价
- **活鱼 / 冰鲜不同扣水比例**：`water_rate` 表分 `live/chilled` 两套默认值，并支持按品种覆盖
  （如活梭子蟹扣水更低）。毛重先去皮得净重（整数克）。
- **挂牌价只能整点调**：`addPriceCard` 强制 `effective_at` 落在整点，非整点直接报错；
  某时刻适用价取 `effective_at <= 当前时刻` 的最新一张。
- **当场退回的筐冲掉、不计货款**：每行支持 `returnGrams`，从毛重中扣除后再算净重与货款；
  整单全部退回时过磅单置 `returned`，**不生成交易、不产生货款**。
- 一条船一晚上卸几次就有几张过磅单，**每张单独定价**（按各自过磅时刻的挂牌价）。

### 2. 分账（保证账平）
- 所有金额用**整数「分」**、重量用**整数「克」**、比例用**万分比**，全程无浮点。
- 每条过磅单一笔交易。**冰钱/油款按整条船整晚实际用量各算一次**，再按各笔货值用
  **大余数法**摊到每笔（各笔分摊之和严格等于整晚成本，有守恒断言）。
- 每笔内部顺序：先扣 3% 码头管理费 + 该笔摊到的冰钱 + 油款，剩余按合伙协议分成；
  非船主船员先取整，**除不尽的零头全部归船主**（`distributeByRatio(..., ownerKey)`）。
- 每笔都有断言：`分账分录之和 === 货款`，不满足直接抛错。
- 船主看到的是**整晚扣完各项后的净收入**（`ownerNetCents`）。

### 3. 支付回调：去重 + 乱序安全的状态机
- `payment_event` 对 `(payment_no, event_no)` 建唯一约束；重复推送只累加 `duplicate_count`。
- 不做相邻状态硬迁移，而是把事件按事件号**重放**得到目标态，再把支付单**幂等收敛**到目标态：
  - 退款事件先于成功事件到达时，重放得到 `refunded`；系统先补出成功 `split` 留痕，再整笔红字
    `refund` 冲回，账本净额为 0，完整保留「成功过又退款」的轨迹。
  - 成功/退款分录都带幂等保护，重复或重放不会重复分账。
- 回调金额与支付单不符直接拒绝（422）。

### 4. 争议冲正
- `reverseAndResplit`：仅对已支付交易；旧当前计划整体红字（`entry_kind=reversal`，负号）留痕，
  旧计划下线，生成 `version+1` 新计划并切当前，再按新计划重新入正分账。
- 红冲 + 重分后该交易账本净额仍等于货款，`reversal` 表登记原因与新旧计划。

### 5. 对账
- 逐笔校验账本净额：已付==货款、退款==0、待付==0；并核对支付态与交易态一致。
- 汇总核对「已付货款合计 == 账本净额合计」，结果落 `reconciliation` 表，终端打印平衡结论与异常明细。

## 主要数据表

| 表 | 作用 |
|---|---|
| `boat` / `partnership` / `partner` | 船、合伙协议、协议方（含船主与船员万分比分成） |
| `water_rate` | 活鱼/冰鲜及品种级扣水率 |
| `price_card` | 挂牌价（整点生效） |
| `night_input` / `boat_night_usage` | 当晚冰价油价、每船整晚用冰用油 |
| `weigh_slip` / `weigh_slip_line` | 过磅单与明细（扣水、退筐、净重、单价快照、行货款） |
| `txn` | 交易（一张有效过磅单一笔） |
| `split_plan` / `split_plan_line` | 分账计划（多版本）与分录 |
| `payment` / `payment_event` | 支付单、只追加的回调事件（去重键） |
| `ledger_entry` | 账本分录（split/refund/reversal，带符号） |
| `reversal` / `reconciliation` | 冲正登记、对账结果 |

## HTTP 接口（业务 API，端口 4000）

| 方法 路径 | 说明 |
|---|---|
| `GET  /api/health` | 健康检查 |
| `GET  /api/boats` | 船与合伙协议分成 |
| `POST /api/price-cards` | 新增挂牌价（非整点 400） |
| `POST /api/weigh-slips` | 创建过磅单（自动生成交易；`lines[].returnGrams` 退筐） |
| `GET  /api/weigh-slips/:id` | 过磅单及明细 |
| `POST /api/settlements/boat-night` | 结算一条船整晚（生成分账计划） |
| `GET  /api/transactions/:id/splits` | 当前分账明细 |
| `POST /api/transactions/:id/reverse` | 争议整笔冲正再重新分账 |
| `POST /api/reconciliations` | 全晚对账 |
| `GET  /api/payments/:paymentNo/events` | 某支付单回调事件台账 |
| `POST /api/payments/callback` | **第三方支付回调入口**（头 `X-Webhook-Token`） |

假支付（端口 4100）：`POST /push` 转发一条回调到业务 webhook；带 `simulateTimeout:true`
时业务端故意不响应以模拟「推一半超时」，由投递引擎重试同一事件来验证去重。

## 目录结构

```
src/
  config.ts                端口/交易日/路径
  db/                      sqlite 封装、建表、清库
  domain/
    money.ts               整数分/克、万分比、零头归船主、大余数分摊（含恒等断言）
    rng.ts                 可复现随机数（固定种子造数）
    types.ts               领域类型与常量
    pricing.ts             扣水率、整点挂牌价、净重/行货款
    weighing.ts            过磅单→交易（退筐冲减）
    settlement.ts          整晚冰油分摊 + 每笔分账
    payment.ts             回调去重、乱序重放状态机、幂等入账
    reversal.ts            整笔红冲再重新分账
    reconciliation.ts      逐笔+总账对账
    seed.ts                编造一整晚数据
    format.ts              终端打印
  api/                     Express 应用、业务路由、webhook
  mockpay/                 假支付服务与故障投递引擎
  scripts/                 drill/seed/reset/serve/selftest
```
