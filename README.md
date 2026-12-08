# 最低工资通知语义核对台

编辑人员从本地通知中识别金额、单位、适用地区、时间及待遇计入口径，并把结论连回原文。仓库内的通知、机构、地区和金额均为合成示例。请以主管部门发布的正式文件办理实际业务。

## 运行

使用 Node.js 22 和仓库锁定的 TypeScript。在已准备依赖的环境运行 `npm run build`，以 `npm test` 运行回归测试，`npm run acceptance` 从命令行验证抽取、交接、回单、回查及标注核验。命令 `npm start -- --help` 查看完整接口。

- 用 `extract` 读取 `fixtures/demo.json` 生成初始快照。语料含地区目录（编号、名称、别名、父级）及带来源、来源性质、发布日期和版本的原文。
- 用 `queue` 看可核对的事实与疑点。使用 `manifest` 按来源、地区或事实类型发出交接单。示例筛选见 `fixtures/manifest-filter.json`。
- 回单记录交接批次 `batch`、交接单摘要 `manifest` 和 `decisions`。每项决定使用交接单中的事实编号 `fact`，以及 `decision`、`reviewer`、`reason`。用 `receive` 接收。重复提交完全相同的回单可以重放。遇到冲突先向原核对人确认。
- 用 `check` 或 `trace` 查一项案例；输入见 `fixtures/case.json`。用 `calendar` 查询一段时间。用 `compare` 查看两份快照对同一组案例的影响，`edition` 查看事实或证据位置变化。
- 用 `search` 搜原文词语，`source` 和 `diagnose` 查整个文档或单个条款。用 `score`、`gate` 对照独立标注和编辑门限，样例见 `fixtures/book.json` 和 `fixtures/quality-policy.json`。
- 各命令输出 JSON。带 `--out` 写新文件，目标文件若已存在且内容不同会拒绝覆盖。快照记录原文和证据坐标，读取时重新抽取核对。坐标按 JavaScript UTF-16 字符串索引计数，包含起点，结束位置不含在内。
- 重新导出受理：`reexport 旧快照 来件`（别名 `relocate`、`re-export`）校验来件中的来源证明（来件编号、通知编号与版本、导出标识、导出方、导出日期，以及可选的新旧快照指纹绑定），在新原文上重新抽取并把旧事实/证据重定位到真实片段，输出按条款分类的差异报告。`correspond 旧快照 来件 对应记录` 校验并生成带摘要的手工对应台账；`carry 旧快照 来件 对应台账`（别名 `receive-reexport`）按重定位结论接收在途回单与旧快照核对决定，写出带沿用链条 `origin` 的新快照。详见下文“重新导出与重定位”。

## 重新导出与重定位

档案组对同一通知的第二次文本导出可能只改换行、全角数字和列表显示，也可能在同一标题下混入很像的旧例，甚至夹带一处语义变化。来件格式为 `{schema:1,kind:"notice-reexport",proof,corpus,inFlight?}`：`proof` 给出有来源证明的导出信息并可绑定新旧快照指纹；`corpus` 是新导出的完整语料；`inFlight` 可携带旧快照上发出的 `manifest` 与已回到核对台的 `receipt`。交付样例为 `fixtures/reexport-package.json`（配套旧语料 `fixtures/reexport-old.json`、新语料 `fixtures/reexport-new.json`、手工对应记录 `fixtures/reexport-correspondence.json`、案例 `fixtures/reexport-case.json`），可用 `npm run fixtures:reexport` 依据当前代码重新生成包裹中的交接单、摘要与事实编号。

处理流程：

1. `npm run build` 后 `extract fixtures/reexport-old.json --out old.json`、`extract fixtures/reexport-new.json --out new.json`；旧快照文件始终可单独 `queue`/`check`/`source` 打开。
2. `node dist/src/cli.js reexport old.json fixtures/reexport-package.json --out relocation.json`。报告逐条给出 `links`：旧版原句（含尾标点）、新原句与双方真实 UTF-16 坐标、证据锚点（`identical`/`normalized`/`changed`/`missing`，全角转写等版式标签）、语义字段差异与守卫命中、附近范围/日期/条款语境得分、在途交接单与回单状态、可否沿用及原因。
3. 分类口径：`layout-relocated` 要求语义身份（金额/待遇、口径、范围、日期、效力、发文者）完全一致且语义证据全部重锚；`duplicate-choice` 表示同一金额在两个小标题下存在同语境候选，机器只给排序建议，必须由 `correspond` 提交编辑选定的 `oldFact→newFact` 并生成带 `digest` 的台账；`semantic-change` 与 `missing-in-new` 一律回到待核对。规范化（NFKC、去空白、全角收拢）只用于定位和比对，其映射绝不充当坐标；负号、否定词、数字单位、引语归属、辖区变化由语义守卫拦截，不算纯排版。
4. `correspond old.json fixtures/reexport-package.json fixtures/reexport-correspondence.json --out ledger.json` 只接受双候选链接内的候选；台账被改动或指纹不匹配会拒绝。
5. `carry old.json fixtures/reexport-package.json ledger.json --out carried.json`：纯版式链接上的旧快照核对记录或在途回单决定按新事实指纹重建为新核对项，`review[].origin` 记录 `via`（`old-review`/`in-flight-receipt`/`manual-correspondence`）、旧事实、旧快照指纹、链接号、台账号与沿用原因；被手工选中的候选才继承旧结论，另一候选仍为待核对；语义变化条款上的回单决定进入 `blocked`，不会套用；旧记录与回单结论冲突时整批拒绝并要求先向原核对人确认。

交付来件的验证结果固定为：6 条旧事实中 4 条纯版式沿用、1 条重复金额双候选（编辑选 `（一）` 候选）、1 条“夜班津贴不计入→计入”的否定词真变化被阻断回待核对；`carry` 应用 5 条决定、阻断 1 条；`check carried.json fixtures/reexport-case.json` 对雾岫市 2026-05-15 全日制月标准选定新片段 `2,160元/月`（真实坐标见报告），未选候选以 `pending-review` 排除，夜班待遇无已批准结论。`npm run acceptance` 已把该流程纳入命令行回归。

## 查询口径

日期同时用于选择当日能够读到的版本和判断条款有效期。同一来源新版本公开后，旧版退出当日查询。每条有效期包含起止日；缺少结束日则持续有效。编辑批准之前，任何正式金额都处于待核对。草案、转述和生效状态不清的材料可回查，不能成为有效金额。

地区先按具体子区、再按祖先区匹配。正式条款中的地区排除同样作用于被排除区的下级。地区相同时，特定人群优先于一般人群，指定用工形式优先于各类用工。相同优先级出现不同金额或待遇时，输出争议和原文。月金额与小时金额独立判断。

只自动发布可确认含义的直接条款。需要另查档次、分辨多个作用域、识别未登记地区、解释带条件的例外或拆解混杂金额时，先查人工核对队列中的原文。未发现适用条款的输出为空，可以用 `trace` 看排除原因。重新导入编辑过的语料会生成新证据快照，旧核对记录仍可用旧文件回查。