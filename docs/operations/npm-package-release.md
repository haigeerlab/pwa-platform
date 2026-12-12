# npm 包发布流程

本流程只处理 `@pwa-platform/*` 库包分发，不替代[业务应用生产发布门禁](release-and-incident-runbook.md)。历史版本的证据见 `tasks/package-distribution/release-*.md`。十个公开包共享一个版本；优先使用基于 **GitHub Actions + npm OIDC Trusted Publishing** 的受控发布路径，本地手动路径仅作应急降级备用。

## 推荐路径：GitHub Actions OIDC 受控发布

十个公开包已在各自的 `package.json` 声明一致的 `repository.url` 与 `repository.directory`（由 `pnpm check:publish` 强制核对），通过 `.github/workflows/release-npm.yml`（`Release npm (OIDC)`）完成零静态密钥发布与 SLSA Provenance 签名：

1. **前置核对**：目标版本已通过常规 PR 统一更新全部十个 `packages/*/package.json` 的 `version` 以及 `packages/vite/skills/pwa-onboarding/SKILL.md` 的 `metadata.version` 并合入 `main`，且该 `main` 提交的完整 CI 全绿。
2. **首次绑定提示（npmjs.com）**：每个公开包需在 npmjs.com 包设置中绑定 Trusted Publisher（Owner：`haigeerlab`、Repo：`pwa-platform`、Workflow：`release-npm.yml`、Environment：`npm-release`）。新建连接有 48 小时 `Pending validation` 窗口，建议绑定后随即发起一次 `workflow_dispatch`（预发布可先走 `dist_tag: next`）完成激活。
3. **手动触发与单次审批**：在 GitHub Actions 选择 `Release npm (OIDC)`（仅允许在 `main` 分支运行），填写：
   - `version`：必须与当前 `main` 上十个包的 `package.json` 版本完全一致；
   - `dist_tag`：`next` 或 `latest`（含 `-` 后缀的预发布版本严禁选择 `latest`）；
   - `dry_run`：可选干跑校验。
   工作流先完成打包、`pnpm check:publish`、`pnpm test:onboarding-smoke` 与 tarball SHA-256 清单生成，随后在受保护的 `npm-release` Environment 暂停等待维护者点击一次 **Approve**。
4. **六层幂等发布与层间轮询**：批准后由 `scripts/publish-npm-packages.mjs` 按严格六层依赖顺序执行 `npm publish --provenance`：
   `contracts` → (`core`, `engine-workbox`, `build-verifier`) → `sw-runtime` → `client-runtime` → `vite` → (`entry-resilience`, `vue`, `react`)。
   - **幂等续跑**：每包发布前先查 registry 是否已存在目标版本，已发布则自动跳过；若中途因瞬时故障中断，修正后直接重跑即可从断点续传。
   - **层间可见性门禁**：受 npm 异步入库延迟影响，每层发布后脚本会轮询 `npm view` 直到目标版本、`dist-tag` 与 tarball `HTTP 200` 全部收敛（默认最多 5 分钟），确认下层可下载后才发布上一层。
5. **发布后收尾**：全部十包可见并打 `v<version>` Annotated Tag 保护，更新 `website/reference/packages.md` 后如需核对线上 `latest` 声明一致性，可显式运行 `pnpm docs:check-public-api -- --registry`。

---

## 应急手动路径：复用 main 的验证（本地 `npm stage` 降级方案）

若 GitHub OIDC 或 Actions 不可用，可退回本地手动路径：目标是从**已通过完整 CI 的 `main` 提交**到十包可安装约十分钟；npm 服务延迟与交互式 2FA 会影响实际时间。先核对该提交的完整 CI 结果和 SHA；若最新 `main` 尚未通过，等待它完成。版本分支只含十包版本号和 Vite 随包 skill 版本，不改运行时代码。若还要改源码或公开契约，先经正常 PR 与完整 CI 合入 `main`。

```bash
version=0.3.2  # 换成本次确定的目标版本
pnpm release:branch npm --version "$version" --create
git diff -- packages/*/package.json packages/vite/skills/pwa-onboarding/SKILL.md
git add packages/*/package.json packages/vite/skills/pwa-onboarding/SKILL.md
git commit -m "chore(release): prepare $version packages"
git push -u origin HEAD
```

以下代码块在同一个交互终端中继续执行，以保留 `version`、`out` 和 `names`；换终端时先恢复这三个值。发布负责人对整批发包授权一次，循环中不再逐包请求操作许可。

创建命令会获取最新 `origin/main`，确认十包原版本一致、工作区干净且分支名未占用，然后创建 `release/npm-<版本>` 并改写版本元数据。提交后核对 `git diff origin/main...HEAD --name-only` 只包含上述版本文件；发布时记录 `main` 基点与发布提交 SHA。无需为这次纯版本改动先开 PR、再跑一遍完整 CI。发布后的元数据、文档与发布记录合成**一次 PR** 回到 `main`，该 PR 自身仍遵守 main 的合并门禁。

## 一次本地候选检查

在干净的发布提交上执行以下命令。构建是为了产生要上传的 `dist`；归档安装冒烟会从 `pnpm pack` 生成的 tarball 安装公开入口，覆盖 `workspace:*` 改写、`files` 和 `exports`。`main` CI 已覆盖的 lint、全仓单测、typecheck、Chrome/Edge/WebKit/Firefox、联网套件及审计不在这里重复。

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm check:publish
pnpm test:onboarding-smoke

out="$(mktemp -d)"
names=(contracts core engine-workbox build-verifier sw-runtime client-runtime vite entry-resilience vue react)
for name in "${names[@]}"; do
  pnpm --filter "@pwa-platform/$name" pack --pack-destination "$out"
done
ls "$out"/*.tgz
shasum -a 256 "$out"/*.tgz
```

发布前只读确认本地 npm 登录账号有组织发布权限、十个目标版本尚未占用，并检查本批 tarball 数量、名称、SHA-256 与发布提交。`@pwa-platform/vite` 随包 skill 的文档链接必须仍可访问；若 `website/` 与线上生产文档不同，先按[文档站流程](documentation-site.md)上线相关内容。网站的“当前 npm 版本”可以在包公开后更新，不因此阻塞包发布。

## 批量提交，再集中验证

先连续提交全部十包，**中途不逐包查询版本或 `latest`**。使用已由 `pnpm pack` 改写依赖的 tarball，不从工作区直接运行 `npm publish`。以下以 npm 暂存发布为例；这是 0.3.1 实际采用的路径。若其中一个提交失败，停止循环，记录已提交项，先只读查明状态，不对未知结果盲目重发。

```bash
for name in "${names[@]}"; do
  npm stage publish "$out/pwa-platform-$name-$version.tgz" --access public --tag latest || break
done
# 整批提交结束后，再查看暂存状态和十个归档的提交结果。
npm stage list
```

暂存版本要通过 `npm stage approve <stage-id>` 才公开。十包全部暂存后，按下方六层依赖顺序批准；每层批准后只确认该层 tarball 返回 HTTP 200，再批准下一层，避免上层已公开而下层尚不可下载。完整版本与 `latest` 检查仍留到整批结束。npm 官方要求**每个**暂存批准都做 2FA；本地登录或一次操作授权不能免除它。若使用直接 `npm publish <tarball>`，也保持同一批量提交顺序，并在全部命令结束后集中验证；直接发布可能产生短暂依赖可下载窗口。

## 顺序

依赖层次为 `contracts`；`core`、`engine-workbox`、`build-verifier`；`sw-runtime`；`client-runtime`；`vite`；`entry-resilience`、`vue`、`react`。

待整批提交和所需批准完成后，一次性核对十个包的版本、`dist-tags.latest`、tarball HTTP 200 与下载内容，并从全新消费项目安装、导入全部公开入口。失败时记录已公开项和待处理项；已发布的同一版本不可覆盖，也不以 `unpublish` 当回滚。最后更新网站当前版本、README、CHANGELOG 与发布记录，合成一次 PR，待 main CI 通过后按文档站流程部署。npm 包全部可安装即为本流程的发布完成点，文档收口单独计时。

## 适用边界

预发布版须按目标 dist-tag 另行核对，不照抄上面的 `latest`。首次公开新包、发布范围变化、依赖或打包规则变化，以及 `main` CI 证据缺失时，按实际差异补做相应验证。业务应用的生产接入仍按 [ADR-0030](../adr/0030-desktop-release-channel.md) 完成对应通道的浏览器、原生安装、真实响应头、部署回滚和恢复演练证据；npm 包可安装不表示业务应用已通过这些门禁。
