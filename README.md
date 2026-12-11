# 地图数据导入 · Map Data Import

## Codex 工单接入

推荐使用 [地图白模工作流](https://github.com/wanghezhenwanghezhen/map-production-workflow/tree/v1.0.0)。将 [单链接说明](https://raw.githubusercontent.com/wanghezhenwanghezhen/map-production-workflow/v1.0.0/CODEX.md) 附在单次工单里即可查阅，无需全局安装。使用统一的 1.2.0 工具组合，先复核要求再设计。底模、地形和生产导出仍由宿主管理。

接收白模工单、场地约束与有依据的分体设计，生成带版本的地图快照。已有 Node.js 22.13+ 时，工单入口可以单文件运行。打开 [Codex 使用说明](CODEX.md) 获取可复制的提示词、离线入口及验证方法。

把 OSM XML/PBF 或带图例的规划图整理成带修订的地图清单。可按栋匹配制作资料、发现缺项、对地标按阶段提问，并将已有补楼提案交给人审。导完即可单独使用 JSON 清单；需要预览或建模时，把文件交给[白模分析](https://github.com/wanghezhenwanghezhen/map-white-model)。

### 从已有地图规划接单

在当前工单目录先执行 `node .map-tools/work-order.mjs --inspect --out review.json`。对照工单填写复核人、原因、原约束和人工项。按 [完整示例与命令](CODEX.md) 编写 `design.json`，为每栋指定稳定 ID，桥连接两栋楼的 ID。然后执行以下命令。

```sh
node .map-tools/work-order.mjs --strict --constraints review.json --design design.json --out source.json --sheets sheets.json
node .map-tools/work-order-model.mjs --strict --constraints review.json --input source.json --check
node .map-tools/work-order-model.mjs --strict --constraints review.json --input source.json
```

一个工单保留一份地块模型。`sheets.json` 为逐栋白模初单，完整包的 `intake` 与分析命令另出每栋四阶段制作单。平台使用 `output/model.mjs` 和仅含入口的 `output/manifest.json`。已有底模或返修时两次白模命令都加 `--out 新候选目录`，经复核后由宿主导出。数字识别覆盖部分明确表述，不能替代原文和设计检查。

如需先取证，导入时以 `--roster roster.json` 替代 `--design`，写 `roster-source.json`。可用完整包执行 `intake → research → evidence → intake --evidence … --review …`。按[逐栋取证流程](https://github.com/wanghezhenwanghezhen/map-production-workflow/blob/v1.0.0/references/research.md)复核来源和适用范围，设计阶段追加 `--roster-source roster-source.json --intake reviewed.json`。仅在获准时才使用付费接口。

## 安装

需要 Node.js 22.13 或更高版本。读取 OSM、识别规划图及导入商店总表时，还需 Python 3.11 或更高版本。全局安装正式发布包：

```sh
npm install --global https://github.com/wanghezhenwanghezhen/map-data-import/releases/download/v1.2.0/map-data-import-1.2.0.tgz
map-data-import --help
```

建议在 Python 虚拟环境里安装 GIS 依赖。Windows PowerShell：

```powershell
python -m venv .venv
$env:MAP_IMPORT_PYTHON = (Resolve-Path .venv/Scripts/python.exe).Path
map-data-import install-gis
```

macOS / Linux：

```sh
python3 -m venv .venv
export MAP_IMPORT_PYTHON="$PWD/.venv/bin/python"
map-data-import install-gis
```

从源码开发可克隆本仓库后执行 `npm ci`，用 `node bin/map-data-import.js` 替代已安装的命令。独立版导入器的 JavaScript 部分只依赖 Node 标准库。

## 跑一个街区

在空目录下执行。示例含两栋原创测试建筑、一条路和另一张可校准的规划图。

```sh
map-data-import example --out sample
map-data-import osm --input sample/block.osm --map-id demo --floor-height 3 --out source.json
map-data-import intake --input source.json --out intake.json
```

第一栋有 8 米高度标签，第二栋只有 3 层。示例显式给出每层 3 米，所以其 9 米结果保留为楼层推估，实高仍在缺项中。规划图可独立走另一条入口：

```sh
map-data-import plan-image --input sample/plan.png --calibration sample/calibration.json --map-id plan-demo --draft-height 2 --out plan-source.json
```

可用 `osm --help` 或 `plan-image --help` 查投影、候选排布规则和高度参数。输出须使用新路径。

## 和白模分析对接

| 交接文件 | 用途 |
|---|---|
| `source.json`（必需） | `map-edit-assist.source/1` 候选快照，含地图 ID、修订、轴向单位、地块和建筑 ID、来源与几何。 |
| `intake.json`（可选） | `map-edit-assist.intake/1`，含逐栋资料路由、已核字段、缺项及冲突。绑定原快照的修订和文件 SHA-256。 |
| `production.json` 与资源（按需） | 若导入时指定 `--production`，两端都传入相同的配置文件。将配置及其引用的模型、原型、图片和目录一并交接，保留相对路径。分析端按内容哈希再次核对。 |

文件名可以自定。跨机器传递时按原字节复制，保留编码和换行。修订或哈希不匹配会停止并提示重新导出。OSM 的水平和垂直单位是米，校准规划图保留游戏单位 `U`。

把上例的两个 JSON 交给安装了白模工具的同事，他们可运行：

```sh
map-white-model --input source.json --intake intake.json --out result
```

对方可直接打开 `result/preview.html` 旋转白模、切换分析图，或打开 `result/production-review.html` 审阅逐栋制作单。[白模分析的安装与独立示例](https://github.com/wanghezhenwanghezhen/map-white-model#readme)

## 取证、补楼与 Agent

- `intake` 可接 `--claims` 和 `--production`。已核字段保留对象、范围、来源和审核人。地标按阶段查缺项，商店、装饰建筑、居民区、公共景观按固定版本查资料。
- `research --input source.json --report intake.json --parcel ID --stage white --session private-session.json` 为已分类的地标执行联网取证。支持 parcel、white、detail、style。此入口使用 api.gptsapi.net 的 Gemini 中转配置和本机环境变量 `GPTSAPI_API_KEY`。只有联网取证需要凭据。同一会话保留既有轮次，HTTP 504 时按高、高、中重试当前轮。`evidence` 可带 `--input --parcel --member --session --claims --source-host --out` 核对引文及原网页。
- `osm --infill-proposals` 导入已有的 ridge、wing、store 设计提案。`--infill-retained` 接上游净距筛选保留的 ID。`--infill-decisions` 从终端逐项确认当前批次的采纳或退回。输出分别记录原 OSM、设计候选与人工决定。
- `shop-catalog --input 表.csv --id 05 --version "完整版本" --out shop` 按稳定 ID 和版本整理商店资料，核对原型参考图、实渲图和模型。
- Agent 可启动 `map-data-import-mcp`，以 stdio 调用 `source_import`、`source_intake`、`stage_research`、`research_intake`。

## 许可与来源

原创代码、文档和随包示例沿用 [Apache License 2.0](LICENSE)。本仓库的首个独立版本从 [map-edit-assist v1.8.0](https://github.com/wanghezhenwanghezhen/map-edit-assist/tree/d0da17db41d26de55eb5781e70e6128656283ffe) 拆出，保留原有数据格式，重新组织命令、依赖和安装包。外部组件与输入资料按各自许可使用。[第三方说明](THIRD-PARTY-NOTICES.md)
