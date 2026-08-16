# dsh-workspace-enhance（dsh工作区加强）

DSH（DeepSeek Harness）Web 界面的侧栏工作区增强插件：以默认工作区浏览器为基础，把左侧栏改造成**工作区文件夹列表**——每个文件夹展开后有 **会话 / 文件 / Git** 三个子 Tab，另加右侧文件预览面板。

## 源码位置与结构

插件根目录：`D:\luisdesk\other\dsh-workspace-enhance`

```
dsh-workspace-enhance/
├── package.json            # 插件清单：dsh.client 清单 + dsh.bundle.patch（安装入口）
├── cordis.patch.yml        # bundle patch：向 profile 注入一行插件配置
├── build.mjs               # 构建脚本（esbuild 原生二进制，产出 web2 ModuleLoader 格式 bundle）
├── tsconfig.json           # 类型检查配置（paths 指向 profile 内的 @deepseek-ai 类型）
├── lib/
│   ├── index.js            # node 半边（宿主进程运行）：RPC 通道 + fs/git/会话删除
│   └── client.js           # client 半边（浏览器运行）：由 src/ 构建，勿手改
├── src/                    # client 半边源码（TypeScript/TSX）
│   ├── client.tsx          # 入口：注册 sidebar.workspaces(priority -1) + shell.overlay
│   ├── store.ts            # 共享 store（预览、删除墓碑、每文件夹子 Tab、视图模式）
│   ├── rpc.ts / contract.ts# RPC 调用封装与类型契约
│   ├── rows.tsx            # 对齐内置样式的文件夹行/会话行
│   ├── highlight.ts        # highlight.js 语法高亮（内联打包）
│   ├── styles.ts           # 全部样式（对齐默认工作区的 --dsw-* 变量）
│   ├── tabs/               # WorkspaceRegion / WorkspaceFolderTabs / Sessions / File / Git
│   └── preview/            # 右侧文件预览面板（shell.overlay 槽位）
└── scripts/                # 测试与校验（node 半边集成测试、渲染测试、真实 store 测试）
```

架构：**node 半边**在宿主进程注册通用 RPC 通道 `/dsh-workspace-enhance`
（`ctx.connection.rpc.handle`，loopback 信任），endpoints：`fs/root`、`fs/list`、
`fs/read`、`git/log`（含 `--graph`）、`git/show`、`git/status`、`session/delete`、
`debug/report`。**client 半边**注册两个槽位：`sidebar.workspaces`（`priority: -1`
遮蔽内置浏览器）渲染文件夹/子 Tab 区域；`shell.overlay`（additive 列表槽）渲染
右侧文件预览面板。

## 功能

| 模块 | 说明 |
|---|---|
| 会话 | 每个工作区文件夹下的会话：打开 / 重命名 / 归档 / 彻底删除（host 删日志，二次确认）；文件夹行：新建会话 / 重命名 / 删除工作区；顶部 ＋新会话 |
| 文件 | 以该文件夹为根的文件树（懒加载、dot 按钮切换显示隐藏文件），点击文件在右侧预览：文本语法高亮 / 图片 / 二进制占位 |
| Git | 顶部 **Changes / Graph** 双视图：Changes=工作区改动列表（点击文件可预览）、Graph=带 ASCII 分支图的提交记录（点击查看单次提交元信息/变更文件/diff）；仅当目录是 git 仓库才显示该 Tab |
| 区头 | 右侧：搜索（展开式输入 + 内容搜索）、添加工作区（系统目录选择器）、视图选项（按工作区/平铺、最近更新/手动） |
| 对齐默认 | 文件夹行 34px、会话行 32px、hover 行为、运行中会话的 8 格矩阵动画点、激活下划线 -1px 的子 Tab、空闲会话灰色状态点 |

## 安装（DSH 插件安装说明）

前置：本机已安装 DSH（`dsh` 命令可用），且已存在 web profile（`C:\Users\yicheng\.dsh\profiles\web`）。

### 1. 添加插件到 profile

在插件目录的**上级目录**（即 `D:\luisdesk\other`）执行：

```powershell
dsh plugin --profile web add file:./dsh-workspace-enhance
```

该命令会：
- 把 `dsh-workspace-enhance` 追加到 profile 的 `dsh.profile.bundles`；
- 因插件声明了 `dsh.bundle.patch`，自动把一行插件配置注入配置树；
- 在 profile 的 node_modules 里安装插件（pnpm `file:` 依赖是**打包拷贝**，只含
  `files` 字段列出的 `lib/` 与 `cordis.patch.yml`，见下方「开发」注意事项）。

### 2. 重启使生效

```powershell
# 先停止当前 web 实例，再：
dsh web
```

重启后左侧栏即为插件界面。验证：

```powershell
# bundle 可访问（含最新 rev）：
Invoke-WebRequest http://127.0.0.1:3080/plugins/dsh-workspace-enhance/client.js
# 合成配置树确认：
dsh --profile web --dump-config
```

### 3. 禁用 / 重新启用

编辑 `C:\Users\yicheng\.dsh\profiles\web\cordis.patch.yml`（顶层必须是 YAML 数组）：

```yaml
# 禁用（恢复默认工作区浏览器）：
- id: dsh-workspace-enhance
  disabled: true
```

删掉这两行（或把 `disabled` 改为 `false`）即重新启用。**每次改动后重启 `dsh web`**。

### 4. 卸载

从 profile 的 `package.json`（`dependencies` 与 `dsh.profile.bundles`）移除
`dsh-workspace-enhance`，删除 `cordis.patch.yml` 中对应行，重跑 `pnpm install` 与
`dsh --profile web --dump-config` 确认，再重启。插件目录本身可整个删除。

## 开发

```powershell
cd D:\luisdesk\other\dsh-workspace-enhance

# 首次：安装构建期依赖（esbuild + highlight.js；会被打进 client bundle，无需进 profile）
npm install --ignore-scripts --legacy-peer-deps

# 构建 / 监听（client 半边改动）
npm run build          # 或 npm run watch（HMR 免刷新热加载浏览器半边）

# 测试
node scripts/test-node.mjs        # node 半边集成测试（需本机 git）
node scripts/dry-run-client.mjs   # client bundle 干跑（ModuleLoader 格式校验）
node scripts/test-real-store.mjs  # 真实 store 引擎 + persist 测试
# 渲染测试：esbuild 打包 scripts/render-tabs-test.tsx 后运行（见该文件头部注释）
```

**注意（重要）**：web profile 用 pnpm 安装的 `file:` 依赖是**打包拷贝**，不是
符号链接——`npm run build` 会把 `lib/*` 同步进
`C:\Users\yicheng\.dsh\profiles\web\node_modules\dsh-workspace-enhance\lib`（在受限
沙箱/权限环境下无法写入时需手动复制，或在普通终端执行构建）。**client 半边**改动靠
HMR 热加载（无需重启）；**node 半边（lib/index.js）改动必须重启 `dsh web`**。

## 已知限制

- 会话「彻底删除」由 host 直接删除 `$DSH_HOME/sessions/<scope>/<sessionId>/`
  目录，不可恢复；工作区记账可能残留该 id，由本插件渲染层过滤。
- Git 为只读（log/show/status），无写操作；Changes 视图点击文件是在右侧预览，
  不是编辑。
- 原生目录选择器在远程/进程内部署可能不可用，此时添加工作区会回退到手动输入路径。
