# 发布门禁、恢复与回滚

[部署指南](DEPLOY.md) · [开发说明](../docs/development.md) · [发布工作流](../.github/workflows/docker-publish.yml) · [恢复工作流](../.github/workflows/release-recover.yml)

## 发布契约

稳定版本的唯一自动发布路径是 `Validate and release containers` 工作流。它依次完成固定源码、质量检查、前后端候选镜像、双平台配对验证、运行验收、镜像晋级，最后公开 GitHub Release。

主分支和 PR 只验证，不更新 `latest`、版本镜像或 Release。公开 Release 的含义是：两个架构的两个镜像均已验证，清单和 SBOM 已上传，所有正式镜像标签已读回确认。GitHub Release 是安装器选择稳定版本的提交点。

两份 GHCR 镜像之间没有跨仓库原子事务；兼容用的两个 `latest` 仍有短暂更新窗口。因此默认安装器一次解析已公开 Release，再把前后端固定为同一清单的两个 digest。不要把“依次写两个 latest”当成强一致部署。

## 完整代码

| 文件 | 职责 |
| --- | --- |
| `.github/workflows/docker-publish.yml` | CI、候选构建、双架构验收、最终发布依赖图 |
| `.github/workflows/release-recover.yml` | 共用发布锁的恢复与稳定渠道回滚入口 |
| `.github/workflows/release-verify.yml` | 对当前已公开镜像进行双架构隔离验收，无发布写入 |
| `.github/actions/release-channel/action.yml` | 在同一发布锁内准备操作、暂存恢复信息并完成发布 |
| `.github/scripts/release-plan.py` | 固定 tag/commit、检查版本和锁文件、绑定构建 artifact |
| `.github/scripts/check-images.py` | 校验 index、真实平台、子镜像 config digest 和 OCI labels |
| `.github/scripts/smoke-release.sh` | 使用临时网络、卷、空数据库运行镜像配对验收 |
| `.github/scripts/publish-release.py` | 核对恢复信息、晋级镜像、公开版本、处理失败与恢复 |
| `deploy/release-manifest.py` | 安装器清单解析、镜像验证和两个 pins 的原子落盘 |
| `deploy/release-bootstrap.json` | 仅供已有 `v3.1.0` 过渡使用的明确镜像配对 |

这些是维护中的发布/部署执行代码。独立测试、故障注入脚本和验证报告仍保留在仓库外，遵循项目文件边界。

## 入口与权限

| 事件 | 行为 | registry / Release 写权限 |
| --- | --- | --- |
| push `main` / `master` | 质量检查、前后端镜像构建与双架构配对验收 | 无 |
| pull request | 同上，不推送候选镜像 | 无 |
| 手动 `operation=validate` | 检查所选源码 | 无 |
| push `vX.Y.Z` | 全部门禁成功后发布稳定版本 | 候选任务仅需 packages:write，最终发布另需 contents:write 和 actions:write |
| main 上手动 `operation=release` | 发布指定的现有稳定 tag | 同上 |
| main 上手动 retry-publish / recover / rollback | 用已验收产物重试发布、恢复中断的操作或回退稳定渠道 | 与最终发布相同 |

仅支持严格的稳定版本 `vX.Y.Z`。`v3.2.0-rc.1`、带 build metadata 的 tag、前导零等均拒绝进入稳定渠道。Fork 的 tag 不允许写入上游。

手动 release 必须从 `main` 工作流发起，tag 对应提交必须位于 `main` 的历史上。镜像和更新日志取自 tag 解析出的完整 SHA。镜像验收和发布脚本使用触发工作流时的提交，按本次清单中的 digest 检查镜像。这样修复脚本后可从 `main` 重新发起发布，无需移动 tag。晋级前和公开前再次核对远端 tag 未被移动。

顶层权限是 `contents:read`。PR 和普通 CI 无 package 写权限；checkout 不持久化凭据；Actions 固定完整 commit SHA；Node 固定 `24.22.3`，runner 使用 Ubuntu 24.04。SBOM 使用该 Node 工具链内的 `npm sbom`，不临时下载未指定版本的 npx 包。

### 仓库设置的边界

工作流内的检查约束这条自动发布路径，不能阻止拥有仓库或包写权限的人直接通过 UI/API 发布、覆盖 GHCR 标签或运行历史旧工作流。建议同时配置：

- 保护 `main`，将工作流的 `result` job 设为必要状态检查。
- 对 `v*` 建立禁止 update/delete 的 tag ruleset；创建规则要允许维护者创建新 tag。
- 开启 GitHub immutable releases，保护公开后的 Git tag 和 Release assets。
- 仅授权必要身份写两个 GHCR 包；完整版本标签的不可覆盖由发布脚本再检查。
- 按维护方式配置 `release` environment 的允许分支/tag，可选加入审批。仅引用 environment 不会自动建立保护规则；不存在时 GitHub 可创建未保护的 environment。

本工作流不把 environment 人工审批作为默认依赖。上述仓库设置须在 GitHub 配置，不由 YAML 自动启用。GitHub immutable releases 不会把 GHCR 标签变成不可变标签。

## 正常发版

以下步骤供下一次正式发版使用，不是安装/升级用户需要执行的步骤。

1. 在 main 提交对应代码、更新日志和版本号。前后端 `package.json`、各自 `package-lock.json` 顶层和根 package 的版本必须一致。
2. `CHANGELOG.md` 要有 `# vX.Y.Z` 标题。通过 main 的 `result` 检查。
3. 创建并推送新的稳定 tag，例如已完成版本更新后的 `v3.1.1`。不要移动已公开的 `v3.1.0`。
4. 等待工作流自动公开 Release。不要提前点击 Publish Release，也不要额外调用 release CLI。

```bash
# 仅在准备好正式发版时执行；这里的版本必须已存在于版本文件和更新日志。
git tag -a v3.1.1 -m 'v3.1.1'
git push origin v3.1.1
```

若 tag 已存在但没有触发发布，可以从 main 手动调用同一条门禁：

```bash
gh workflow run docker-publish.yml --ref main \
  -f operation=release -f release_tag=v3.1.1
```

使用 `GITHUB_TOKEN` 创建 tag 通常不会递归触发另一条 push workflow；需要显式 dispatch 时按上例调用。本方案并不依靠两个工作流之间隐式的 Release 事件衔接。

### 候选与正式标签

每个组件先只推送：

```text
candidate-<完整commit>-<run_id>-<run_attempt>
```

后续全部引用构建动作返回的 index digest。候选 artifact 含组件名、版本、完整 SHA、run ID 和 attempt，组装清单时必须全部吻合。禁止跨 run 或重跑 attempt 混用两端输出。

两个架构运行验收成功后，使用 `docker buildx imagetools create` 将已验证的 index 原样关联到以下标签，不重新构建：

| 标签 | 规则 |
| --- | --- |
| `X.Y.Z` | 若已存在且 digest 不同则失败；不覆盖 |
| `sha-<完整40位SHA>` | 同上；不再生成可能碰撞的短 SHA 别名 |
| `X`、`X.Y`、`latest` | 兼容浮动渠道，写前记录原 digest，写后读回 |

普通发布必须高于所有曾公开且使用稳定版本格式的 Release，即使此前做过渠道回滚也不例外。旧任务晚完成不能覆盖新版本。

最终 Release 包含 `release-manifest.json`、`backend-sbom.cdx.json`、`frontend-sbom.cdx.json`。BuildKit 的 SBOM/provenance 保留在镜像 index 中。清单 schema 版本为 1，字段严格校验，任何变更都需同步修改生成器、发布器和安装器。

## 安装与升级保持原入口

```bash
curl -fsSL https://raw.githubusercontent.com/hicocos/tg-vault/main/install.sh | bash
```

已有目录也继续使用：

```bash
./deploy/install.sh
```

`--non-interactive`、`--skip-source-update`、`--build`、`--compat` 保留。普通安装/升级现在执行：

1. 获取安装目录互斥锁，包含源码更新后的 exec 重载。
2. 读取一次 `/releases/latest`，固定该对象的 tag/asset ID。
3. 下载该 Release 的清单，并检查 tag 对应 SHA。
4. 从同一清单取 backend/frontend 两个 index digest，db-migrate 使用相同 backend digest。
5. 拉取两端，核对实际 digest、版本、修订、来源和平台；失败时旧应用尚未停止。
6. 沿用 PostgreSQL 启动、停旧应用、plan、migrate、健康启动的顺序。
7. 健康成功后，原子写入 `.env` 的 `TG_VAULT_BACKEND_IMAGE` 与 `TG_VAULT_FRONTEND_IMAGE`。

API 失联、清单丢失、镜像拉取失败或配对错误默认停止。显式 `--build` 使用当前源码和本次独立 local image refs，属于源码部署路径，不宣称经过稳定发布门禁；它保留此前 stable pins，不把临时源码镜像写成稳定渠道。

基础 Compose 仍支持未设置 pins 时的 `latest`，但直接使用两个 `latest` 不具备清单配对保证。**成功运行新安装器后，直接 `docker compose pull/up` 会保留已锁定的版本；升级到新的稳定版仍运行原安装器命令。** 自定义 override 若改变三项应用镜像配对会被安装器拒绝。

### 首个受门禁控制的版本之前

既有 `v3.1.0` 没有新清单，不能因此让所有现有安装立即失败。本仓库包含唯一的过渡记录：成功 run `46692526317`、源码 `09c2457bd764932d66dad413ba25c6f1a992058b`、两个明确的 index digest。

仅当 latest 恰为已公开的 `v3.1.0` 且没有清单资产时使用它；仍须检查远端 tag 与实际镜像。其他版本缺清单、清单损坏或下载失败都不回退。该记录不修改历史 Release、tag 或镜像，也不代表历史镜像包含后续 main 的修复。首次新版发布后默认自动改用新 Release 清单。

## 失败处理与恢复

发布、恢复、回滚共用 `tg-vault-release-production` concurrency group，`cancel-in-progress:false`。候选构建可以并行；正式标签和稳定指针的修改串行化。默认 concurrency 只保留一个 pending job，新的等待任务可能取代旧等待任务；运行中的事务不被新任务取消。不要假设执行顺序等于版本顺序。

GitHub Releases 只用于实际版本。发布和回滚在首次写入正式镜像标签前，把目标清单、变更前后的摘要、原稳定版 ID 和运行标识写入临时 Actions 产物 `tg-vault-pending-release`。脚本读回并核对来源、摘要和本次运行的快照后才会修改渠道。快照只含发布元数据，不含凭据或部署环境配置。

发布、回滚或故障补偿完成后，脚本按 ID 删除该临时产物并确认清理结果。只有最终发布和恢复任务需要 `actions:write` 来执行[产物清理](https://docs.github.com/en/rest/actions/artifacts#delete-an-artifact)。中断后如有未完成的快照，新发布和回滚会停止。请在仓库的 Actions 产物保留期内恢复，避免删除对应运行或快照。

| 失败位置 | 行为 |
| --- | --- |
| 质量、任一组件构建、任一平台验收 | 无正式镜像/Release 变更 |
| draft 或附件准备 | Release 保持 draft；正式标签尚未改变 |
| 晋级中途、第二个组件失败 | 在同一锁内恢复原有浮动标签和 latest selector，读回确认 |
| 发布 API 超时 | 先查询远端是否已公开；已公开则向前完成，不盲目撤回 |
| 临时产物清理失败 | 保持已完成的发布，通过恢复入口核对实际状态并清理 |
| runner 被终止、取消、全局网络故障 | 用 Actions 中的快照核对实际状态并恢复 |

已创建的完整版本/SHA 标签不删除或重写。原先不存在的新 major/minor 别名可能保留，恢复结果会列出这些标签。由于同一 manifest 可能被其他标签引用，脚本不会删除 digest。旧稳定 Release 和安装器选择点保留。

恢复时使用中断操作的目标版本号。

```bash
gh workflow run release-recover.yml --ref main \
  -f operation=recover -f tag=vX.Y.Z
```

没有可用快照、存在多个快照、目标版本不符或原指针被其他路径修改时，脚本会停止。若快照已经过期，先人工核对公开版本及两端的镜像摘要。

若质量检查、两个候选镜像、清单和双架构验收都已通过，只有 `publish` 阶段失败，可在处理完中断的操作后，使用原发布运行的 ID 重试发布。

```bash
gh workflow run release-recover.yml --ref main \
  -f operation=retry-publish -f tag=vX.Y.Z -f run_id=123456789
```

此操作在同一发布锁内核对原运行和各任务结果，只读取该次尝试的清单与两份 SBOM，再按正常发布流程核对 Git 标签、镜像摘要、版本及已有附件。不会重建镜像或混用其他运行的产物。原运行的验收未通过、产物已过期或与标签不符时，重试会停止。

质量/构建阶段的暂时故障可使用 **Re-run all jobs**。不要只重跑失败 job 后混用不同 attempt 的候选：artifact 绑定会明确拒绝这种组合。已经进入晋级并留下固定版本镜像的失败，先恢复稳定渠道；修复代码或重建得到不同 digest 时使用新的 patch 版本。已公开版本在 prepare 阶段拒绝重建。发布器自身对同一已公开 manifest 提供无写入的幂等核对。

## 回滚稳定渠道

目标必须为已公开稳定 Release，有有效 manifest，或是唯一获准的历史 `v3.1.0` 记录。回滚仍校验 tag/SHA、两个平台和 OCI 版本，再复用已有 digest。

```bash
gh workflow run release-recover.yml --ref main \
  -f operation=rollback -f tag=v3.1.0
```

该操作仅修改两个 `latest` 及 GitHub 的 latest Release selector。它不删除坏版本，不移动 Git tag，不修改 Release assets，不改 major/minor 别名，不连接服务器。固定版本用户和跟随 major/minor 的用户需要明确选择其他版本；不能暗示他们自动回滚。后续正常发版仍使用高于历史最高版本的新版本号。

## 服务器与数据库回滚

渠道回滚只改变下一次安装器选择的版本，不会倒转已部署实例的数据库。迁移是按文件分别提交；即使后续迁移失败，先前文件也可能已生效。旧后端检测到新迁移记录时会拒绝启动。

升级前保存 `.env`、两个实际运行 digest、数据库及完整 `/data`。若要求同一维护时点，可先停止 backend/frontend，再运行 `BACKUP_DIR=/安全的备份目录 ./deploy/backup.sh`；备份脚本会保留“原后端已停止”的状态，避免备份结束后重新写入产生时间窗口。数据库保持运行供 pg_dump 使用。反代配置、外部存储和 BT 数据另行备份。

准备使用旧版本时先拉取旧 manifest 的两端 digest，用目标旧 backend 执行只读 `node dist/scripts/database.js check` 检查当前数据库；通过后才能按维护流程切换整对镜像。不能使用旧镜像的 `migrate` 来降级数据库，不能删除迁移账本绕过检查。

若 schema 不兼容，优先发布向前修复；必须降级时，使用同一备份批次的数据库、完整 `/data` 和原密钥恢复，并先在独立环境演练。`restore-verify.sh` 只验证备份结构和校验和，不等同于完成恢复，也不证明应用可运行。禁止 `docker compose down -v` 作为回滚手段。

## 验证方案

### 无发布写入的检查

```bash
actionlint .github/workflows/docker-publish.yml .github/workflows/release-recover.yml
bash -n deploy/install.sh deploy/install-runtime.sh .github/scripts/smoke-release.sh
python3 deploy/release-manifest.py validate deploy/release-bootstrap.json
```

main / PR 自动运行 schema、依赖审计、后端类型与构建、前端 lint 与构建，以及 amd64 和 arm64 两套原生镜像构建。每个架构都在独立 runner 上启动空数据库和本地前后端镜像，执行与正式发布相同的迁移、页面和 API 检查。此阶段不登录 GHCR，不推送镜像或创建 Release。

发布执行脚本、清单解析器或本验收工作流变更进入 main 时，会自动对当前已公开的配套镜像做验收。维护者也可单独运行以下工作流。它固定一次 Release 选择，在两个独立 runner 中使用临时数据库执行真实验收，只有 contents/packages 读取权限：

```bash
gh workflow run release-verify.yml --ref main
```

正式候选阶段按清单中的 digest 校验镜像来源、平台和版本，再次执行双平台运行验收。也可在已具备 QEMU/Buildx 的**独立测试机**上对一份有效 manifest 执行：

```bash
bash .github/scripts/smoke-release.sh /绝对路径/release-manifest.json linux/amd64
bash .github/scripts/smoke-release.sh /绝对路径/release-manifest.json linux/arm64
```

脚本会创建独立网络/卷并执行真实迁移、readiness、前端静态文件和代理链路。它只对临时空库写入，不能替代已有版本数据库升级演练，也不覆盖真实 Telegram、第三方存储或浏览器交互回归。

### 需要覆盖的故障矩阵

| 场景 | 必须观察到的结果 |
| --- | --- |
| 后端审计失败或前端编译失败 | 正式标签及 `/releases/latest` 不变 |
| 仅一个组件成功 | 无配对清单，无 publish |
| 缺 arm64、重复平台、把 attestation 当平台 | 镜像门禁失败 |
| 任一平台 revision/version/source/config digest 不符 | 镜像门禁失败 |
| 迁移失败、/readyz 失败、前端代理返回错误或 SPA HTML | 运行门禁失败，无 publish |
| 前后端来自不同 run/attempt | 清单组装失败 |
| tag 在排队或构建期间被移动 | prepare 或最终发布失败 |
| 旧版本 job 晚于新版本完成 | SemVer 检查阻止倒退 |
| 已存在同版本镜像但 digest 不同 | 不覆盖，失败退出 |
| 第二个 latest 写入失败 | 原浮动标签恢复、Release 未公开，补偿完成后清理快照 |
| API 写成功但客户端丢失响应 | 读回确认；不重复误补偿 |
| runner 在任意正式写入后被终止 | 未处理的快照阻止下一发布，recover 可核对恢复 |
| 发布已公开但快照尚未清理 | recover 向前完成并清理快照，保留公开镜像 |
| 重复发布已公开且清单相同的版本 | 不创建新的 Release 或恢复快照 |
| 安装时 latest 指针变化 | 始终使用第一次解析的同一份 manifest |
| 清单、拉取或版本检查失败 | 不停旧服务，不源码兜底，不写新 pins |
| 健康失败或原子写入失败 | 两个旧 pins 不会只更新一端；迁移后不盲目启动旧应用 |
| 两个安装器同时运行 | 第二个在改配置/迁移前退出 |

涉及 GHCR 或 GitHub Release 写入的故障演练必须在独立仓库和独立镜像包进行。演练副本需要明确替换代码中的固定仓库和镜像身份，并先准备一个已公开的基线版本及完整的两个 latest；生产代码不提供任意目标覆盖开关。模拟 API/registry 测试只能证明状态处理逻辑，不能替代真实 registry 与 Actions 集成验收。

### 参考

- [GitHub concurrency 行为](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
- [GitHub immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)
- [GitHub 事件触发限制](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
- [Docker index 原样晋级](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/)
- [Docker index/config 检查](https://docs.docker.com/reference/cli/docker/buildx/imagetools/inspect/)

GitHub 当前文档还提供 `queue: max`。本工作流使用被 actionlint 1.7.12 识别的默认单 pending 语法；若后续启用多项排队，仍必须保留 SemVer 检查和持久恢复，不能把队列顺序当成版本顺序。
