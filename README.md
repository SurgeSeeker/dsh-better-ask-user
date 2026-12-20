<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omdsh-dev/dsh-better-ask-user/main/docs/assets/hero-dark.svg">
    <img src="https://raw.githubusercontent.com/omdsh-dev/dsh-better-ask-user/main/docs/assets/hero-light.svg" width="100%" alt="dsh-better-ask-user — 清晰、可控、不催命的交互式提问体验">
  </picture>
</p>

<h1 align="center">dsh-better-ask-user</h1>

<p align="center">
  <strong>让 Agent 向你提问变得清晰、可控、不催命，同时死守必须由人拍板的底线。</strong><br>
  Markdown 与移动端友好卡片 · 实时倒计时与输入续期 · 可选超时默认项 · 计划审批永不自动通过。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-better-ask-user"><img src="https://img.shields.io/npm/v/dsh-better-ask-user.svg" alt="npm 版本"></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/github/license/omdsh-dev/dsh-better-ask-user?color=blue"></a>
  <a href="package.json"><img alt="DSH 0.3.0-rc.1" src="https://img.shields.io/badge/DSH-0.3.0--rc.1-246FA3"></a>
  <a href="https://github.com/omdsh-dev/dsh-better-dsh"><img alt="Part of Better DSH" src="https://img.shields.io/badge/part%20of-dsh--better--dsh-246FA3"></a>
</p>

<p align="center">
  <a href="#它能带来什么">核心价值</a> ·
  <a href="#两套清晰的等待与安全边界">等待与边界</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#常用设置">设置</a> ·
  <a href="#常见问题">排查</a> ·
  <a href="#开发">开发</a>
</p>

---

## 它能带来什么

- **打字打一半不再突然超时**：卡片内实时展示等待进度与剩余时间；只要你正在填写说明或切换选项，倒计时会自动续期，不会催命打断你的思路。
- **好读、好按、移动端同样顺手**：问题与选项支持完整的 Markdown 排版（代码块、强调、列表等），提供键盘快捷键操作，在窄屏与移动端自动重排并保证大触控热区。
- **无人值守时也能按你的规则推进**：支持对「普通会话」与「Goal 长期目标」分别配置超时后的处理方式——你可以选择挂起等你回来补答（默认），也可以选择超时后自动采用推荐默认项继续执行。
- **死守关键变更的人工审批底线**：`plan-review` / `exit_plan_mode` 计划审批始终无限期等待人工决策，**绝不自动批准**，不受普通提问超时设置影响。
- **PTC 模式下同样完整生效**：配合共享依赖 [dsh-better-ptc](https://github.com/omdsh-dev/dsh-better-ptc)，在 `run_code` 脚本中向你提问时会自动冻结脚本计时，等你从容回答；共享服务未挂载时，插件会自动启用本地豁免兜底。

## 两套清晰的等待与安全边界

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omdsh-dev/dsh-better-ask-user/main/docs/assets/flow-dark.svg">
    <img src="https://raw.githubusercontent.com/omdsh-dev/dsh-better-ask-user/main/docs/assets/flow-light.svg" width="100%" alt="dsh-better-ask-user 普通提问与计划审批的安全边界">
  </picture>
</p>

- **普通提问（`ask_user_question`）**：你可以选择限时等待（默认 `120` 秒，支持 `30s / 2m / 5m / 10m` 快捷档或自定义秒数）或无期限等待；即使限时超时转入挂起态，你依然可以随时回到卡片补答，回答会自动送回会话。
- **计划审批（`plan-review`）**：永远等待你明确批准或拒绝；历史提问与审批记录均可直接在对话记录里回看。

## 快速开始

验收基线为 **DSH `0.3.0-rc.1`**。可单独安装（自动带入共享依赖 `dsh-better-ptc`），也可随 [Better DSH](https://github.com/omdsh-dev/dsh-better-dsh) 整套安装：

```sh
# 单独安装本插件
dsh plugin --profile <profile> add dsh-better-ask-user

# 或安装 Better DSH 全家桶（已包含本插件）
dsh plugin --profile <profile> add dsh-better-dsh
```

> 安装或升级后请**重启对应 profile**（Desktop 桌面端请完全退出后重新打开），只刷新网页不会重建客户端模块图。不要同时显式添加本插件与 `dsh-better-dsh`。

## 常用设置

在 Plugins 页的 `dsh-better-ask-user`（或 Better DSH 的「集成设置 → Questions」）中调整，**全部设置保存即生效，无需重载 profile**：

| 设置项 | 默认值 | 可选值与效果 |
| --- | --- | --- |
| **等待模式与时长**（`questionTimeoutSeconds`） | `120` 秒 | 限时等待（`1` 秒～`2,147,483` 秒，含快捷预设）或无期限等待（`-1`） |
| **普通提问超时行为**（`timeoutBehavior`） | `native` | `native`（转挂起态，等你回来补答）或 `default`（超时后采用推荐默认项继续） |
| **Goal 目标下超时行为**（`goalTimeoutBehavior`） | `native` | 独立控制运行长期目标时的超时策略，方便无人值守跑通长任务 |

## 常见问题

<details>
<summary><strong>提问卡片没有出现怎么办？</strong></summary>

1. 请先**完整重启 Desktop / profile**：仅刷新页面或热重载不会重建 DSH 客户端模块图。
2. 打开 WebView 开发者工具，检查 `globalThis.__DSH_BOOT__.entries` 是否包含 `dsh-better-ask-user`；如果没有，说明客户端半边未加载，请检查插件安装日志并重启。
3. 若客户端已加载但 PTC 嵌套提问在等待期间断连，超时转 pending 后会由 `userQuestions` 投影自动恢复可补答卡片。
</details>

## 开发

```sh
npm install
npm run build      # 构建宿主 ESM 与浏览器客户端 closure
npm run typecheck  # 宿主 + 浏览器双 tsconfig 类型检查
npm test           # pretest 自动构建并运行全量测试
```

## 许可

[Apache License 2.0](LICENSE)。
