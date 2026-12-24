# DSH 协作复核循环（Codex / Cursor）

把 DeepSeek Harness（DSH）和 **Codex** 或 **Cursor** 接成一条可审核、可验证的交付循环：

1. 外部代理阅读仓库，给出实施方案；此阶段只读。
2. DSH 亲自实现方案并在本地验证。
3. 外部代理读取真实工作区差异，返回 `approved` 或 `changes_requested`，后者必须给出具体、可执行的 `requiredChange`。
4. DSH 逐项修改并再次请求复核；循环往复，直到外部代理批准当前工作区指纹。
5. 只有批准后 **且用户明确要求提交、推送或发布**，`cross_review_publish` 才要求同一个外部代理提交并推送。若用户只要求实现并复核，通过后就停下并汇报，不主动推送。插件会核对远端分支确实指向已批准的本地提交，然后才报告发布成功。DSH 本身不执行提交或推送。

## 安装

### 从 GitHub 安装（推荐）

```sh
git clone https://github.com/eason-zh/dsh-cross-review-loop.git ~/dsh-cross-review-loop
```

打开 DSH 的 **插件 → 添加插件**，选择克隆下来的 `dsh-cross-review-loop` 目录（或填入该目录的绝对路径），启用 **Codex / Cursor 协作复核循环**，重启 DSH，然后新建一个对话。macOS 上不需要构建，也不需要执行 `npm install`。

每个 [GitHub Release](https://github.com/eason-zh/dsh-cross-review-loop/releases) 还附带适合 Mac 的 zip 和兼容 npm 的 tarball。解压 zip 后，在 **添加插件** 中选择解压出的 `dsh-cross-review-loop` 文件夹即可。npm 包名是 `dsh-cross-review-loop`；如果它已在你的 npm registry 中，也可以直接在 **添加插件** 中输入该包名。

## 使用条件

- 当前 DSH profile 已加载内置的 **Agents Anywhere Agent Bridge**，且所选 `codex` 或 `cursor` 代理已安装、启用并正在运行。插件通过 DSH 原生 `spawn` 子代理，把 `agentOptions` 设为桥接的 `connector/<agent>` 模型。
- 所选外部代理必须已登录并信任目标工作目录。Cursor 对未信任的新目录可能返回 `Workspace Trust Required: ... is not trusted`；请先在 Cursor 中打开并信任该目录（或为该代理启用相应信任选项），然后重试。插件会把该原因显示出来，但不会自行修改代理的信任设置。
- Git 仓库至少有一次提交，当前位于某个分支上；开始运行时工作区必须干净。
- 发布前至少配置一个远端，且外部代理能够通过该远端的认证。

## 使用方式

在 **插件 → 添加插件** 里选择本目录安装，或让 DSH 用 `plugin_manager` 安装本目录。安装后在对话中直接提出需求即可，例如：

> 用 Cursor 先出方案，DSH 来实现；让 Cursor 复核，有问题就继续改，通过后再让它提交并推送。

如果只需要方案和复核、不希望推送，请明确说明，例如：“用 Codex 规划和复核这个改动，通过后告诉我，不要提交或推送。”

DSH 会按引导依次使用以下工具：

| 工具 | 作用 |
| --- | --- |
| `cross_review_start` | 建立运行，让所选外部代理以只读方式制定方案并返回步骤。 |
| `cross_review_review` | 把 DSH 的变更摘要、验证结果与仓库差异交给外部代理复核，返回结论与必须修改项。 |
| `cross_review_publish` | 仅在已批准且内容未变时可用；要求外部代理提交并推送，并核对远端。 |
| `cross_review_status` | 列出运行，或查看某次运行的方案、轮次、批准是否仍有效、错误与发布结果。 |
| `cross_review_cancel` | 取消未结束的运行（外部调用进行中时不能取消）。 |

运行状态存放在仓库的 `.git/dsh-cross-review/runs/` 下：不进入提交，不会弄脏工作区，重载插件后仍可继续；通过 `git rev-parse --absolute-git-dir` 定位，因此 Git worktree 也能用。

## 保证与边界

- **复核绑定到内容。** 指纹覆盖相对本次基线提交的全部变更文件（已跟踪变更、未忽略的未跟踪文件、删除、内容及可执行位），是提交无关的 SHA-256。把已批准内容提交不会使批准失效；批准后内容再发生任何变化都会失效，必须重新复核才能发布。
- **复核者不能偷偷改代码。** 如果外部代理在规划、复核或发布期间改动工作区，该结果立即作废并撤销批准；插件不会悄悄还原它的改动。
- **发布经过验证，不靠口头声明。** 插件检查工作区仍等于批准的指纹且干净，找到上游分支，再用 `git ls-remote` 比对本地 `HEAD`。只说“已推送”但远端不一致时，状态不会变成已发布。
- **受管流程中只有外部复核者推送。** 运行未结束时，DSH 的常用 Shell 工具如果参数包含 `git push` 会被阻止，并提示用 `cross_review_publish` 或取消运行。本插件自身没有 `git commit` / `git push` 逻辑。
- **不是安全沙箱。** 推送守卫是常见 Shell 工具参数的模式匹配，不能阻止刻意混淆的脚本或其他工具；外部代理在方案/复核阶段“只读”也靠提示与事后指纹检测，而不是硬隔离。重要仓库仍应使用正常评审和分支保护。
- **额度与时限。** 每次方案、复核、发布都会启动一个外部代理子会话，可能消耗 Codex/Cursor 额度。默认最多 8 轮复核，硬上限 30；耗尽后仅在用户同意继续时才能上调 `maxRounds` 继续。方案/复核单次最多等待 10 分钟，发布最多 15 分钟，超时会取消本次调用。
- **本地数据。** 发给外部代理的提示包含任务、方案、DSH 自述和受限的仓库 diff（默认 48,000 字符）。未跟踪文件中明显属于密钥的名字会被跳过，但已跟踪的密钥仍可能出现在 Git diff 中。不要把绝不能提供给该外部代理的密钥放进用于运行此流程的仓库。

## 开发与验证

没有运行时依赖，不需要构建；运行测试需要 Node 22+ 和 PATH 中的 Git。

```sh
node --test test/service.test.js
```

测试会新建临时 Git 仓库（含裸远端），用脚本化的假代理验证方案生成、修改轮次、批准失效、复核者篡改检测、发布核验、失败回退、取消与推送守卫匹配；不消耗外部代理额度。内部结构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
