# dsh-session-manager

**DeepSeek Harness 会话管家**

[English](./README.md) | **简体中文**

`dsh-session-manager` 是面向 DeepSeek Harness（DSH）的插件，让你在一个面板里维护本地会话存储，并让历史会话可被搜索。它将旧格式会话日志升级到当前格式、安全回收磁盘空间、原地撤回对话，并提供按工作区手动启用的搜索索引与只读模型搜索工具。插件提供双语 Web UI、统一后台任务中心，以及默认安全的开关策略。

仓库：[u9521/dsh-session-manager](https://github.com/u9521/dsh-session-manager) · 包名：`dsh-session-manager` · 许可证：[MIT](./LICENSE)

## 功能全景

### 1. 会话格式升级

- 将已存储的 JSONL 会话从旧格式（v0–v3）原地升级到 v4。
- 优先升级子会话/子代理会话，再升级父会话；跳过正在使用中的会话；作为可取消的后台任务运行并展示实时进度。
- 按会话输出结果分类（已升级、使用中跳过、不支持、损坏、未找到、已是当前版本、错误），便于定位失败原因。

### 2. 旧代文件清理

- 清理会话升级后遗留在旁边的过期代际文件。
- 只删除规范的旧代文件，绝不触碰当前 v4 产物与 `session.lock`；跳过运行中、驻留内存或非当前格式的会话。

### 3. 归档会话管理

- 物理删除前先检视影响范围：级联的子代理/侧会话、回溯（rewind）分支（每条均需显式选择保留或删除）、绑定的定时任务，以及通过停止门禁检查的运行中工作。
- 在独占租约下自叶到根永久删除归档会话，清理已确认的定时任务与存储域，释放驻留句柄，并支持取消归档。
- 可从“归档清理”标签页或归档会话的右键菜单（**取消归档** / **永久删除归档会话**）进入。

### 4. 未引用附件清理

- 扫描本地内容寻址附件存储，找出未被任何会话引用的图片和文件。
- 通过保护期为最近的对象提供保护：默认 60 分钟，最长可配置为 30 天。
- 支持图片缩略图与完整预览，清理时二次校验，提示无法读取的会话日志，并在有会话运行时阻止清理。

### 5. 原地会话撤回

- 将对话撤回至任意用户消息：原地截断会话日志，并把该消息文本回填到输入框作为草稿。
- 支持继承前缀（分叉历史）；执行全树停止门禁（绝不强制终止运行中的工作）；原子重写 v4 JSONL/Zstd；旧格式日志先自动升级；级联删除切点之后的子代理/侧会话。
- 保留切点之前的子代理与独立的 fork/rewind 会话；确认前展示精确的删除范围与阻塞项。

### 6. 工作区搜索索引与模型搜索工具

- 按工作区手动启用：在“搜索与索引”标签页中启用、停用、重建、清空或压缩全文索引；归档会话默认不参与索引与搜索。
- Schema v1 SQLite FTS5 索引由 `worker_threads` 中的单写者管理，支持中文分词、标题加权与可选的工具结果索引。查询支持 AND、OR、`"精确短语"`、`-排除`、CJK 文本、代码标识符以及 `field:value` 过滤。
- 提供 6 个只读模型工具：`session_search`、`session_event_search`、`session_trace`、`session_event_trace`、`session_event_read` 与 `cross_workspace_session_search`。
- 模型工具默认关闭，由 3 层策略（全局 → 工作区 → 会话）治理；跨工作区搜索默认关闭；未启用索引的工作区默认仅能搜索当前会话历史。

### 7. 统一后台任务中心

- 所有耗时操作（格式升级、旧代清理、附件扫描/清理、归档删除、撤回、索引任务）统一进入任务中心，使用共享/独占资源锁（`fs:sessions`、`fs:attachments`、`db:search`）、FIFO 公平调度、实时进度与取消。
- 跟踪任务阶段与结果，可跳转到所属标签页或重试，并能检测并重试降级的搜索 Worker。

## 运行要求

- **DeepSeek Harness** `^0.3.0-rc.1`
- **Node.js** `^24.22.3 || >=26.13.1`
- **pnpm** —— 构建源码和运行 `dsh plugin --profile web add` 都需要它（后者内部会转发给 pnpm 执行）。可通过 `corepack enable` 启用，或执行 `npm install -g pnpm` 安装（参见 [pnpm 安装说明](https://pnpm.io/installation)）。仓库通过 `package.json` 的 `packageManager` 固定 pnpm 版本。
- 格式升级、旧代清理、归档删除与撤回需要 JSONL 持久化后端

---

## 快速安装 (推荐 / 一行命令)

直接通过 GitHub `dist` 分支安装（CI 自动构建产物，无需手动克隆或本地编译）：

```sh
dsh plugin --profile web add github:u9521/dsh-session-manager#dist
```

确认已安装列表中包含 `dsh-session-manager`：

```sh
dsh plugin --profile web list
```

安装后**重启 web**（`dsh web`）并**硬刷新浏览器**（`Ctrl+Shift+R` / `Cmd+Shift+R`）。

### 启用接线

`dsh-session-manager` 是一个 DSH bundle：`package.json` 中的 `dsh.bundle.patch` 指向 `cordis.patch.yml`。启用时，`cordis.patch.yml` 会自动完成接线：

- 停用默认的 `session-query-sqlite` 插件；
- 插入 `session-manager-query`（`dsh-session-manager/query`），即按工作区划分的 SQLite FTS5 查询后端，索引路径为 `dshPath('state', 'session-manager', 'search.db')`；
- 挂载 `session-manager`（`dsh-session-manager`），提供 HTTP 路由、`sessionSearchTools` 服务以及 `dsh.client` 中声明的 Web UI 贡献。

简而言之，该 bundle 会用 `dsh-session-manager/query` 替换默认的 `session-query-sqlite` 后端，并挂载会话管家宿主插件。

---

## 更新

### 远程安装（`#dist`）

通过插件管理器拉取最新的 `dist` 发布版本：

```sh
# 原地更新
dsh plugin --profile web update dsh-session-manager

# 或重新 add dist 分支
dsh plugin --profile web add github:u9521/dsh-session-manager#dist
```

更新后**重启 web**（`dsh web`）并**硬刷新浏览器**（`Ctrl+Shift+R` / `Cmd+Shift+R`）。

### 本地源码安装

本地安装时通过软链接（`link:`）方式接入 profile，因此源码升级仅需**拉取最新提交并重新构建**，无需再次执行 `dsh plugin add`：

```sh
cd ~/.dsh/plugins/dsh-session-manager
git pull
pnpm run build
```

*（若依赖有变动，请在构建前先执行 `pnpm install`。）*

构建完成后**重启 web**（`dsh web`）并**硬刷新浏览器**（`Ctrl+Shift+R` / `Cmd+Shift+R`）。

---

## 本地开发与源码构建

### 环境要求

- **pnpm** —— 可通过 `corepack enable` 启用，或执行 `npm install -g pnpm` 安装（参见 [pnpm 安装说明](https://pnpm.io/installation)）。`dsh plugin --profile web add` 内部会转发给 pnpm，因此无论哪种安装方式都需要先准备好 pnpm。
- **Node.js** `^24.22.3 || >=26.13.1`，与 DSH 自身的下限一致。

### 1. 克隆

推荐克隆到 `~/.dsh/plugins/dsh-session-manager`：

```sh
git clone https://github.com/u9521/dsh-session-manager.git ~/.dsh/plugins/dsh-session-manager
cd ~/.dsh/plugins/dsh-session-manager
```

### 2. 构建

构建产物（`lib/`）不随源码分支提交，本地开发需要自行构建：

```sh
pnpm install
pnpm run build
```

`pnpm run build` 会将宿主、查询、查询 Worker 与客户端 bundle 输出到 `lib/`。可用以下命令验证构建：

```sh
pnpm run test
```

### 3. 本地安装

```sh
dsh plugin --profile web add ~/.dsh/plugins/dsh-session-manager
```

也可以在 DSH Web UI 中打开 **Plugins → Add plugin** 并选择仓库目录（本地目录安装会链接该目录而非复制）。bundle 加载的是构建后的 `lib/` 产物，因此修改源码后请重新构建。

然后**重启 web**（`dsh web`）并**硬刷新浏览器**（`Ctrl+Shift+R` / `Cmd+Shift+R`）。

---

## 快速使用

可以通过以下入口打开会话管家：

- **插件页**：进入 **插件 → 已安装 → 会话管家**。会话管家以配置视图嵌入在插件设置页中，因此不再占用侧栏空间；插件设置页通过 `meta.detail` 展示一行简短说明（`docs/DETAIL.md` / `docs/DETAIL.zh.md`），而不展示完整 README。
- **工作区右键菜单**：选择 **搜索此工作区的会话**，直接跳转到插件设置页并聚焦至该工作区的“搜索与索引”标签页。
- **会话右键菜单**：归档会话提供 **取消归档** 与 **永久删除归档会话**。
- **消息操作**：每条用户消息下方都有 **撤回** 按钮，用于打开撤回预览；会话运行期间该按钮不可用。
- **会话面板**：**模型会话搜索** 区块用于调整会话级工具覆盖项；当外部插件接管面板宿主后，该区块会自动隐藏。

配置视图包含五个标签页——格式升级、旧代清理、搜索与索引、归档清理、附件清理——以及统一的背景任务条。

### 默认安全行为

- **工作区搜索索引默认关闭。** 需在“搜索与索引 → 工作区索引管理”中按工作区手动开启；未开启的工作区不会被索引。
- **模型搜索工具默认关闭。** 需先打开全局开关，再按 3 层策略（全局 → 工作区 → 会话）解析可见性；跨工作区搜索默认关闭；未启用索引的工作区仅在允许时暴露当前会话历史工具。
- **归档会话默认不参与索引与搜索**，只能被显式检视、取消归档或永久删除。
- **附件清理默认提供 60 分钟保护期**（最长可配置为 30 天）；有会话运行时阻止清理，遇到无法读取的会话日志时需显式确认。
- **破坏性操作需要确认。** 撤回绝不强制终止运行中的工作，且撤回对话上下文不会还原本地工作区中的文件改动。

## 面向外部插件的松耦合集成

会话管家与其他 DSH 插件保持松耦合：

- **`ctx.sessionSearchTools`** — 宿主端提供的可选 Cordis 服务。外部插件可读取与更新全局、工作区、会话三级工具策略，解析生效策略，监听策略变化，并清理会话策略。该服务通过 Cordis 解析，集成插件无需直接导入本包。
- **`registerExternalPanelHost(id)`** — 任何外部插件都可以调用 `ctx.sessionSearchTools.registerExternalPanelHost(id)` 接管会话级搜索工具控制；它返回幂等的注销函数。只要至少有一个外部宿主注册，会话管家就会隐藏自身独立的会话面板槽位并向客户端报告已链接状态，从而避免面板重复。

完整的服务契约、策略解析规则与集成流程见 [docs/search-and-tools.md](./docs/search-and-tools.md)。

## 开发与验证命令

```bash
pnpm run build        # 将宿主、查询、查询 Worker 与客户端 bundle 构建到 lib/
pnpm run lint         # ESLint、类型检查（check）、测试类型检查与格式检查
pnpm run test         # 运行 Node 与客户端两套测试
pnpm run test:node    # Node 测试运行器（test/**/*.test.ts）
pnpm run test:client  # Vitest 客户端测试
pnpm run check        # 仅做类型检查，不产出也不打包
pnpm run fmt          # 使用 Prettier 格式化源码、配置与 locale
```

## 设计文档

设计按模块拆分（以下文档均为英文）：

- [架构（Architecture）](./docs/architecture.md) — 包结构、宿主/客户端两半、共享服务、任务中心与数据流。
- [升级与清理（Upgrade and cleanup）](./docs/upgrade-and-cleanup.md) — 会话格式升级与清理管线：旧代文件、归档会话与未引用附件。
- [撤回（Rollback）](./docs/rollback.md) — 原地会话撤回：边界、安全门禁、原子写入与草稿回填。
- [搜索与工具（Search and tools）](./docs/search-and-tools.md) — 工作区搜索索引、FTS5 Worker、模型工具、策略治理与外部插件集成。
- [UI 规范（UI spec）](./docs/ui-spec.md) — Web UI 布局、组件与交互规范。

---

## 卸载

无论是通过 `dist` 分支安装还是通过本地源码链接安装，均使用以下命令卸载：

```sh
dsh plugin --profile web remove dsh-session-manager
```

卸载后重启 web 并硬刷新浏览器。若本地不再需要源码，可删除克隆目录：

```sh
rm -rf ~/.dsh/plugins/dsh-session-manager
```

---

## 许可证

[MIT](./LICENSE)
